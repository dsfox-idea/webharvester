import { expect, test } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpConnection } from '../../plugin/server/cdp.ts';
import { ExtensionTabs } from '../../plugin/server/extension-tabs.ts';
import type { ScriptRunner } from '../../plugin/server/extension-worker.ts';
import { GrowserBrowser, GrowserEndpoint, GrowserLauncher, GrowserProfile } from '../../plugin/server/growser.ts';

interface SentMessage {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/**
 * Stands in for the global WebSocket: records what is sent and answers through
 * `reply`, or refuses the handshake as a declined approval does (HTTP 403).
 */
class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = [];
  static refuse = false;
  static replies: Record<string, unknown> = {};

  readonly url: string;
  readonly sent: SentMessage[] = [];

  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.instances.push(this);
    setTimeout(() => this.dispatchEvent(new Event(FakeSocket.refuse ? 'error' : 'open')));
  }

  send(data: string): void {
    const message = JSON.parse(data) as SentMessage;
    this.sent.push(message);
    if (message.method in FakeSocket.replies) this.reply(message.id, FakeSocket.replies[message.method], message.sessionId);
  }

  reply(id: number, result: unknown, sessionId?: string): void {
    const data = JSON.stringify(sessionId ? { id, result, sessionId } : { id, result });
    setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data })));
  }

  close(): void {
    setTimeout(() => this.dispatchEvent(new Event('close')));
  }
}

const realWebSocket = globalThis.WebSocket;

function useFakeSocket(replies: Record<string, unknown> = {}, refuse = false): void {
  FakeSocket.instances = [];
  FakeSocket.replies = replies;
  FakeSocket.refuse = refuse;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
}

/** A profile directory whose DevToolsActivePort names `port`, as Growser writes it. */
function profileWithPort(port: number | string): GrowserProfile {
  const directory = mkdtempSync(join(tmpdir(), 'growser-profile-'));
  writeFileSync(join(directory, GrowserProfile.portFileName), `${port}\n/devtools/browser/0b1c`);
  return new GrowserProfile(directory);
}

/** Answers every HTTP request with 404, as the approval-mode DevTools server does. */
async function approvalServer(): Promise<Server> {
  const server = createServer((_request, response) => response.writeHead(404).end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

class StubLauncher extends GrowserLauncher {
  readonly launched: string[] = [];
  private readonly running: boolean;

  constructor(browser: GrowserBrowser, running: boolean, env: NodeJS.ProcessEnv = {}) {
    super(browser, env, 'linux');
    this.running = running;
  }

  override async isRunning(): Promise<boolean> {
    return this.running;
  }

  protected override async launch(binary: string): Promise<void> {
    this.launched.push(binary);
  }
}

/** Nothing listens on the discard port. */
const silent = new GrowserBrowser(GrowserEndpoint.url('http://127.0.0.1:9'));

test.afterEach(() => {
  globalThis.WebSocket = realWebSocket;
});

test.describe('GrowserProfile', () => {
  test('is the user data directory the fork names on each platform', () => {
    expect(GrowserProfile.defaultFor({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32').directory).toBe(
      'C:\\Users\\u\\AppData\\Local\\Growser\\User Data',
    );
    expect(GrowserProfile.defaultFor({ HOME: '/Users/u' }, 'darwin').directory).toBe('/Users/u/Library/Application Support/Growser');
    expect(GrowserProfile.defaultFor({ HOME: '/home/u' }, 'linux').directory).toBe('/home/u/.config/growser');
    expect(GrowserProfile.defaultFor({ HOME: '/home/u', XDG_CONFIG_HOME: '/cfg' }, 'linux').directory).toBe('/cfg/growser');
  });

  test('reads the port from the first line of DevToolsActivePort, else 9222', () => {
    expect(profileWithPort(53117).port()).toBe(53117);
    expect(profileWithPort('garbage').port()).toBe(9222);
    expect(new GrowserProfile(join(tmpdir(), 'growser-no-such-profile')).port()).toBe(9222);
  });
});

test.describe('GrowserEndpoint', () => {
  test('uses the main profile in approval mode unless GROWSER_CDP_URL names an endpoint', async () => {
    const approval = GrowserEndpoint.approval(profileWithPort(53117));
    expect([approval.needsApproval, approval.httpBase, approval.isLocal]).toEqual([true, 'http://127.0.0.1:53117', true]);
    expect(await approval.socketUrl()).toBe('ws://127.0.0.1:53117/devtools/browser');

    const custom = GrowserEndpoint.fromEnv({ GROWSER_CDP_URL: 'http://localhost:9333/' });
    expect([custom.needsApproval, custom.httpBase, custom.isLocal]).toEqual([false, 'http://localhost:9333', true]);
    expect(GrowserEndpoint.url('http://10.0.0.5:9222').isLocal).toBe(false);
  });

  test('counts an HTTP 404 as listening and a refused connection as not', async () => {
    const server = await approvalServer();
    try {
      const port = (server.address() as AddressInfo).port;
      expect(await GrowserEndpoint.approval(profileWithPort(port)).listening()).toBe(true);
    } finally {
      server.close();
    }
    expect(await silent.endpoint.listening()).toBe(false);
  });
});

test.describe('CdpConnection', () => {
  test('routes calls on an attached target through its session id', async () => {
    useFakeSocket({ 'Target.attachToTarget': { sessionId: 'S1' }, 'Runtime.evaluate': { result: { value: 2 } } });
    const connection = await CdpConnection.open('ws://127.0.0.1:1/devtools/browser');
    const session = await connection.attach('T1');
    expect(await session.send('Runtime.evaluate', { expression: '1+1' })).toEqual({ result: { value: 2 } });

    const [attach, evaluate] = FakeSocket.instances[0].sent;
    expect([attach.method, attach.params, attach.sessionId]).toEqual(['Target.attachToTarget', { targetId: 'T1', flatten: true }, undefined]);
    expect([evaluate.method, evaluate.sessionId]).toEqual(['Runtime.evaluate', 'S1']);
  });

  test('matches replies by id when they arrive out of order', async () => {
    useFakeSocket();
    const connection = await CdpConnection.open('ws://127.0.0.1:1/devtools/browser');
    const first = connection.send('A.first');
    const second = connection.send('B.second');
    const socket = FakeSocket.instances[0];
    socket.reply(socket.sent[1].id, 'second');
    socket.reply(socket.sent[0].id, 'first');
    expect(await Promise.all([first, second])).toEqual(['first', 'second']);
  });
});

test.describe('GrowserBrowser', () => {
  test('keeps one connection for every call and reopens it only after it closed', async () => {
    useFakeSocket({
      'Browser.getVersion': { product: 'Chrome/159.0.8154.59' },
      'Target.getTargets': { targetInfos: [{ targetId: 'P', type: 'page', url: 'https://x.example/' }] },
      'Target.createTarget': { targetId: 'N' },
    });
    const browser = new GrowserBrowser(GrowserEndpoint.approval(profileWithPort(53117)));
    expect(await browser.version()).toBe('Chrome/159.0.8154.59');
    expect(await browser.targets()).toEqual([{ id: 'P', type: 'page', url: 'https://x.example/' }]);
    expect(await browser.newTab()).toEqual({ id: 'N', type: 'page', url: 'about:blank' });
    expect(FakeSocket.instances.map((socket) => socket.url)).toEqual(['ws://127.0.0.1:53117/devtools/browser']);

    browser.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(browser.isConnected).toBe(false);
    await browser.version();
    expect(FakeSocket.instances).toHaveLength(2);
  });
});

test.describe('GrowserLauncher', () => {
  test('passes only the webharvester switch: the main profile refuses the debugging port', () => {
    expect(new GrowserLauncher(silent).arguments).toEqual(['--enable-webharvester']);
  });

  test('looks in GROWSER_PATH first, then the Store alias and installer paths on Windows', () => {
    const launcher = new GrowserLauncher(silent, { GROWSER_PATH: 'D:\\g.exe', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32');
    expect(launcher.candidates()).toEqual([
      'D:\\g.exe',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\growser.exe',
      'C:\\Users\\u\\AppData\\Local\\Growser\\Application\\growser.exe',
      'C:\\Program Files\\Growser\\Application\\growser.exe',
    ]);
  });

  test('looks in the app bundles on macOS and on PATH on Linux', () => {
    expect(new GrowserLauncher(silent, { HOME: '/Users/u' }, 'darwin').candidates()).toEqual([
      '/Applications/Growser.app/Contents/MacOS/Growser',
      '/Users/u/Applications/Growser.app/Contents/MacOS/Growser',
    ]);
    expect(new GrowserLauncher(silent, { PATH: '/usr/bin:/opt/g' }, 'linux').candidates()).toEqual([
      '/usr/bin/growser',
      '/usr/bin/growser-browser',
      '/opt/g/growser',
      '/opt/g/growser-browser',
    ]);
  });

  test('asks to turn on remote debugging when Growser runs without it', async () => {
    const browser = new GrowserBrowser(GrowserEndpoint.approval(profileWithPort(9)));
    const launcher = new StubLauncher(browser, true);
    await expect(launcher.ensureReady()).rejects.toThrow(/remote debugging is off\. .*chrome:\/\/inspect\/#remote-debugging/);
    expect(launcher.launched).toEqual([]);
  });

  test('explains a missing binary instead of launching anything', async () => {
    const browser = new GrowserBrowser(GrowserEndpoint.approval(profileWithPort(9)));
    await expect(new StubLauncher(browser, false, { PATH: '' }).ensureReady()).rejects.toThrow(/Growser not found .*set GROWSER_PATH/);
  });

  test('does not launch for an explicit endpoint', async () => {
    const launcher = new StubLauncher(new GrowserBrowser(GrowserEndpoint.url('http://192.0.2.1:9222')), false);
    await expect(launcher.ensureReady()).rejects.toThrow(/Nothing answers at http:\/\/192\.0\.2\.1:9222/);
    expect(launcher.launched).toEqual([]);
  });

  test('says the user did not allow the connection when the approval is declined', async () => {
    const server = await approvalServer();
    try {
      useFakeSocket({}, true);
      const port = (server.address() as AddressInfo).port;
      const launcher = new StubLauncher(new GrowserBrowser(GrowserEndpoint.approval(profileWithPort(port))), true);
      await expect(launcher.ensureReady()).rejects.toThrow(/did not allow the DevTools connection/);
      expect(launcher.launched).toEqual([]);
    } finally {
      server.close();
    }
  });

  test('connects without launching when the approval server listens', async () => {
    const server = await approvalServer();
    try {
      useFakeSocket({ 'Browser.getVersion': { product: 'Chrome/159.0.8154.59' } });
      const port = (server.address() as AddressInfo).port;
      const launcher = new StubLauncher(new GrowserBrowser(GrowserEndpoint.approval(profileWithPort(port))), true);
      expect(await launcher.ensureReady()).toBe('Chrome/159.0.8154.59');
      expect(FakeSocket.instances[0].url).toBe(`ws://127.0.0.1:${port}/devtools/browser`);
    } finally {
      server.close();
    }
  });
});

class FakeRunner implements ScriptRunner {
  readonly expressions: string[] = [];
  private readonly replies: unknown[];

  constructor(...replies: unknown[]) {
    this.replies = replies;
  }

  /** A reply that is an Error is thrown, as a failed Runtime.evaluate would be. */
  async evaluate<T>(expression: string): Promise<T> {
    this.expressions.push(expression);
    const reply = this.replies.shift();
    if (reply instanceof Error) throw reply;
    return reply as T;
  }
}

test.describe('ExtensionTabs', () => {
  test('loads a page in a visible tab, brought to the front, and returns its html', async () => {
    const runner = new FakeRunner({ tabId: 3, previousTabId: 1, url: 'https://x.example/?q=%22' }, '<html></html>');
    expect(await new ExtensionTabs(runner).load('https://x.example/?q="')).toEqual({
      tabId: 3,
      previousTabId: 1,
      url: 'https://x.example/?q=%22',
      html: '<html></html>',
    });
    expect(runner.expressions[0]).toContain('url: "https://x.example/?q=\\""');
    expect(runner.expressions[0]).toContain('active: true');
    expect(runner.expressions[0]).toContain('chrome.windows.update(tab.windowId, { focused: true })');
    expect(runner.expressions[1]).toContain('target: { tabId: 3 }');
  });

  test('closes the tab and gives focus back when reading the page fails', async () => {
    const runner = new FakeRunner({ tabId: 5, previousTabId: 1, url: 'chrome-error://chromewebdata/' }, new Error('Cannot access contents'), undefined);
    await expect(new ExtensionTabs(runner).load('https://nowhere.example/')).rejects.toThrow(/Could not read https:\/\/nowhere\.example\/ .*Cannot access contents/);
    expect(runner.expressions[2]).toBe(ExtensionTabs.closeExpression({ tabId: 5, previousTabId: 1 }));
  });

  test('closes the tab it opened when loading fails', async () => {
    const runner = new FakeRunner({ tabId: 4, error: 'page did not finish loading within 20000 ms' }, undefined);
    await expect(new ExtensionTabs(runner).load('https://slow.example/')).rejects.toThrow(/Could not load https:\/\/slow\.example\/ .*20000 ms/);
    expect(runner.expressions[1]).toBe(ExtensionTabs.closeExpression({ tabId: 4 }));
    expect(runner.expressions[1]).toContain('chrome.tabs.remove(4)');
  });

  test('reports a failure before any tab existed without closing anything', async () => {
    const runner = new FakeRunner({ error: 'Error: No current window' });
    await expect(new ExtensionTabs(runner).load('https://x.example/')).rejects.toThrow(/No current window/);
    expect(runner.expressions).toHaveLength(1);
  });
});
