interface PendingCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CdpMessage {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * One DevTools protocol WebSocket: calls are matched to replies by id and time
 * out one by one. A browser connection carries many targets at once, each
 * behind the sessionId that Target.attachToTarget returned (flat mode).
 */
export class CdpConnection {
  private readonly socket: WebSocket;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private open = true;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => this.receive(String(event.data)));
    socket.addEventListener('close', () => {
      this.open = false;
      this.failAll(new Error('DevTools connection closed'));
    });
  }

  /** Resolves once the socket is open; in approval mode that is when the user allows it. */
  static open(url: string, timeoutMs = 5_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`DevTools connection to ${url} was not accepted within ${timeoutMs} ms`));
      }, timeoutMs);
      socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve(new CdpConnection(socket));
        },
        { once: true },
      );
      socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error(`DevTools connection to ${url} was refused`));
        },
        { once: true },
      );
    });
  }

  get isOpen(): boolean {
    return this.open;
  }

  send<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000, sessionId?: string): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  /** Attaches to a target and returns the session its calls go through. */
  async attach(targetId: string): Promise<CdpSession> {
    const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    return new CdpSession(this, sessionId);
  }

  close(): void {
    this.socket.close();
  }

  private receive(data: string): void {
    const message = JSON.parse(data) as CdpMessage;
    if (message.id === undefined) return; // protocol events are not subscribed to
    const call = this.pending.get(message.id);
    if (!call) return;
    this.pending.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`));
    else call.resolve(message.result);
  }

  private failAll(error: Error): void {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }
}

/** One attached target on a browser connection. */
export class CdpSession {
  private readonly connection: CdpConnection;
  readonly sessionId: string;

  constructor(connection: CdpConnection, sessionId: string) {
    this.connection = connection;
    this.sessionId = sessionId;
  }

  send<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    return this.connection.send<T>(method, params, timeoutMs, this.sessionId);
  }

  async detach(): Promise<void> {
    if (!this.connection.isOpen) return;
    await this.connection.send('Target.detachFromTarget', { sessionId: this.sessionId }).catch(() => undefined);
  }
}
