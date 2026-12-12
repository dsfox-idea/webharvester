import { execFile, spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { CdpConnection, type CdpSession } from './cdp.ts';
import { log } from './log.ts';

const execFileAsync = promisify(execFile);

/** What a tool needs before it touches the browser. */
export interface BrowserGate {
  /** Resolves once the browser answers; may start it. */
  ensureReady(): Promise<string>;
}

export interface CdpTarget {
  id: string;
  type: string;
  url: string;
}

/**
 * Growser's default user data directory. With remote debugging switched on in
 * chrome://inspect, Growser writes the port it listens on to DevToolsActivePort
 * there. The directory names come from the fork: Growser/User Data under
 * LOCALAPPDATA (install_static), Growser under Application Support
 * (brave_main_delegate.cc), growser under the XDG config home
 * (chrome_paths_linux.cc).
 */
export class GrowserProfile {
  static readonly portFileName = 'DevToolsActivePort';
  static readonly defaultPort = 9222;

  readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  static defaultFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): GrowserProfile {
    switch (platform) {
      case 'win32':
        return new GrowserProfile(win32.join(env.LOCALAPPDATA ?? '', 'Growser', 'User Data'));
      case 'darwin':
        return new GrowserProfile(posix.join(env.HOME ?? '', 'Library', 'Application Support', 'Growser'));
      default:
        return new GrowserProfile(posix.join(env.XDG_CONFIG_HOME || posix.join(env.HOME ?? '', '.config'), 'growser'));
    }
  }

  get portFile(): string {
    return (this.directory.includes('\\') ? win32 : posix).join(this.directory, GrowserProfile.portFileName);
  }

  /** The first line of DevToolsActivePort, or 9222 as Chromium itself falls back to. */
  port(): number {
    try {
      const port = Number(readFileSync(this.portFile, 'utf8').split('\n')[0].trim());
      return Number.isInteger(port) && port > 0 && port < 65536 ? port : GrowserProfile.defaultPort;
    } catch {
      return GrowserProfile.defaultPort;
    }
  }
}

/**
 * Where Growser's DevTools socket is. By default, the main profile through the
 * approval mode of chrome://inspect: the browser asks the user to allow every
 * connection. GROWSER_CDP_URL names a DevTools HTTP endpoint instead, for a
 * Growser started with --remote-debugging-port on its own --user-data-dir.
 */
export class GrowserEndpoint {
  private readonly profile?: GrowserProfile;
  private readonly url?: string;

  private constructor(profile?: GrowserProfile, url?: string) {
    this.profile = profile;
    this.url = url?.replace(/\/+$/, '');
  }

  static approval(profile: GrowserProfile): GrowserEndpoint {
    return new GrowserEndpoint(profile);
  }

  static url(baseUrl: string): GrowserEndpoint {
    return new GrowserEndpoint(undefined, baseUrl);
  }

  static fromEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): GrowserEndpoint {
    return env.GROWSER_CDP_URL ? GrowserEndpoint.url(env.GROWSER_CDP_URL) : GrowserEndpoint.approval(GrowserProfile.defaultFor(env, platform));
  }

  get needsApproval(): boolean {
    return this.profile !== undefined;
  }

  get httpBase(): string {
    return this.url ?? `http://127.0.0.1:${this.profile!.port()}`;
  }

  get description(): string {
    return this.url ?? `${this.httpBase} (port from ${this.profile!.portFile})`;
  }

  get isLocal(): boolean {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(this.httpBase).hostname);
  }

  /** Whether a DevTools server answers at all; in approval mode it answers HTTP with 404. */
  async listening(): Promise<boolean> {
    try {
      await fetch(`${this.httpBase}/json/version`, { signal: AbortSignal.timeout(2_000) });
      return true;
    } catch {
      return false;
    }
  }

  /** The browser target's socket; approval mode accepts it without the browser guid (devtools_http_handler.cc). */
  async socketUrl(): Promise<string> {
    if (this.profile) return `${this.httpBase.replace(/^http/, 'ws')}/devtools/browser`;
    const response = await fetch(`${this.httpBase}/json/version`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`GET ${this.httpBase}/json/version answered ${response.status}`);
    return ((await response.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl;
  }
}

/**
 * One browser connection for the server's lifetime. In approval mode each new
 * connection asks the user, so it is opened once and reopened only after it
 * closed. Targets are reached through Target.* on it, not over HTTP.
 */
export class GrowserBrowser {
  static readonly approvalTimeoutMs = 60_000;

  readonly endpoint: GrowserEndpoint;
  private connection?: CdpConnection;
  private connecting?: Promise<CdpConnection>;

  constructor(endpoint: GrowserEndpoint) {
    this.endpoint = endpoint;
  }

  get isConnected(): boolean {
    return this.connection?.isOpen ?? false;
  }

  connect(): Promise<CdpConnection> {
    if (this.connection?.isOpen) return Promise.resolve(this.connection);
    this.connecting ??= this.open().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  /** The browser's product line, e.g. "Chrome/159.0.8154.59". */
  async version(): Promise<string> {
    return (await (await this.connect()).send<{ product: string }>('Browser.getVersion')).product;
  }

  async targets(): Promise<CdpTarget[]> {
    const { targetInfos } = await (await this.connect()).send<{ targetInfos: { targetId: string; type: string; url: string }[] }>(
      'Target.getTargets',
    );
    return targetInfos.map((info) => ({ id: info.targetId, type: info.type, url: info.url }));
  }

  async newTab(url = 'about:blank'): Promise<CdpTarget> {
    const { targetId } = await (await this.connect()).send<{ targetId: string }>('Target.createTarget', { url });
    return { id: targetId, type: 'page', url };
  }

  async closeTarget(id: string): Promise<void> {
    await (await this.connect()).send('Target.closeTarget', { targetId: id });
  }

  async attach(id: string): Promise<CdpSession> {
    return (await this.connect()).attach(id);
  }

  close(): void {
    this.connection?.close();
  }

  private async open(): Promise<CdpConnection> {
    const url = await this.endpoint.socketUrl();
    if (this.endpoint.needsApproval) log(`asking Growser to allow a DevTools connection at ${url}`);
    this.connection = await CdpConnection.open(url, this.endpoint.needsApproval ? GrowserBrowser.approvalTimeoutMs : 5_000);
    return this.connection;
  }
}

/**
 * Starts Growser with the bundled extension when it is not running, and gets
 * the browser connection. The main profile accepts DevTools only through the
 * approval mode (brave-core#95), so no debugging switch is passed.
 */
export class GrowserLauncher implements BrowserGate {
  static readonly enableHint =
    'Turn it on once in Growser: open chrome://inspect/#remote-debugging and check "Allow remote debugging for this browser instance". ' +
    'Growser then asks you to allow each connection.';

  private readonly browser: GrowserBrowser;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;

  constructor(browser: GrowserBrowser, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) {
    this.browser = browser;
    this.env = env;
    this.platform = platform;
  }

  get arguments(): string[] {
    return ['--enable-webharvester'];
  }

  /** Binary locations to try: GROWSER_PATH first, then where the Store, the installer or setup.sh put Growser. */
  candidates(): string[] {
    const explicit = this.env.GROWSER_PATH ? [this.env.GROWSER_PATH] : [];
    switch (this.platform) {
      case 'win32': {
        const local = this.env.LOCALAPPDATA ?? '';
        return [
          ...explicit,
          win32.join(local, 'Microsoft', 'WindowsApps', 'growser.exe'),
          win32.join(local, 'Growser', 'Application', 'growser.exe'),
          win32.join(this.env.ProgramFiles ?? 'C:\\Program Files', 'Growser', 'Application', 'growser.exe'),
        ];
      }
      case 'darwin':
        return [
          ...explicit,
          '/Applications/Growser.app/Contents/MacOS/Growser',
          posix.join(this.env.HOME ?? '', 'Applications', 'Growser.app', 'Contents', 'MacOS', 'Growser'),
        ];
      default:
        return [
          ...explicit,
          ...(this.env.PATH ?? '')
            .split(posix.delimiter)
            .filter(Boolean)
            .flatMap((dir) => [posix.join(dir, 'growser'), posix.join(dir, 'growser-browser')]),
        ];
    }
  }

  findBinary(): string | undefined {
    // lstat, not existsSync: a Microsoft Store app alias is a reparse point that stat() refuses with EACCES.
    return this.candidates().find((path) => {
      try {
        lstatSync(path);
        return true;
      } catch {
        return false;
      }
    });
  }

  async isRunning(): Promise<boolean> {
    try {
      if (this.platform === 'win32') {
        const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq growser.exe', '/FO', 'CSV', '/NH']);
        return /"growser\.exe"/i.test(stdout);
      }
      await execFileAsync('pgrep', ['-x', this.platform === 'darwin' ? 'Growser' : 'growser(-browser)?']);
      return true;
    } catch {
      return false; // pgrep exits 1 when nothing matches
    }
  }

  /** Makes sure the browser connection is open, starting Growser if it is not running. Returns the browser line. */
  async ensureReady(timeoutMs = 30_000): Promise<string> {
    if (this.browser.isConnected) return this.browser.version();
    const endpoint = this.browser.endpoint;
    if (!(await endpoint.listening())) {
      if (!endpoint.needsApproval || !endpoint.isLocal) {
        throw new Error(`Nothing answers at ${endpoint.description}; start Growser there with --remote-debugging-port and its own --user-data-dir`);
      }
      if (await this.isRunning()) throw new Error(`Growser is running, but remote debugging is off. ${GrowserLauncher.enableHint}`);
      const binary = this.findBinary();
      if (!binary) throw new Error(`Growser not found (tried ${this.candidates().join(', ')}); install it or set GROWSER_PATH`);
      await this.launch(binary, timeoutMs);
    }
    try {
      const version = await this.browser.version();
      log(`Growser answers: ${version}`);
      return version;
    } catch (error) {
      if (!endpoint.needsApproval) throw error;
      throw new Error(
        `Growser did not allow the DevTools connection: it was declined, or not answered within ${GrowserBrowser.approvalTimeoutMs / 1000} s. ` +
          'Retry to be asked again.',
      );
    }
  }

  protected async launch(binary: string, timeoutMs: number): Promise<void> {
    log(`launching ${binary} ${this.arguments.join(' ')}`);
    let spawnError: Error | undefined;
    const child = spawn(binary, this.arguments, { detached: true, stdio: 'ignore' });
    child.on('error', (error) => (spawnError = error));
    child.unref();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (spawnError) throw new Error(`Could not start ${binary}: ${spawnError.message}`);
      if (await this.browser.endpoint.listening()) return;
    }
    throw new Error(`Started ${binary}, but remote debugging is off. ${GrowserLauncher.enableHint}`);
  }
}
