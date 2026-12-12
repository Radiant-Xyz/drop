export type SocketState =
  | "connecting"
  | "connected"
  | "disconnected"
  | "unauthenticated";

type Socket = Pick<
  WebSocket,
  | "readyState"
  | "send"
  | "close"
  | "onopen"
  | "onclose"
  | "onerror"
  | "onmessage"
>;
type Options = {
  createSocket?: (url: string) => Socket;
  schedule?: (
    callback: () => void,
    delay: number,
  ) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
  random?: () => number;
  now?: () => number;
};

/** Transport only: persistent subscriptions are replayed; one-off commands are not. */
export class ReconnectingWebSocket {
  private socket: Socket | undefined;
  private state: SocketState = "connecting";
  private listeners = new Set<(message: string) => void>();
  private stateListeners = new Set<(state: SocketState) => void>();
  private incoming: string[] = [];
  private outgoing: string[] = [];
  private subscriptions = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private openedAt: number | undefined;
  private disposed = false;
  private url: string;
  private createSocket: NonNullable<Options["createSocket"]>;
  private schedule: NonNullable<Options["schedule"]>;
  private cancel: NonNullable<Options["cancel"]>;
  private random: NonNullable<Options["random"]>;
  private now: NonNullable<Options["now"]>;

  constructor(url: string, options: Options = {}) {
    this.url = url;
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url));
    this.schedule = options.schedule ?? ((fn, delay) => setTimeout(fn, delay));
    this.cancel = options.cancel ?? clearTimeout;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.connect();
  }

  private setState(state: SocketState) {
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  private connect() {
    if (this.disposed || this.state === "unauthenticated") return;
    let socket: Socket;
    try {
      socket = this.createSocket(this.url);
    } catch {
      this.retry();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket || this.disposed) return;
      this.openedAt = this.now();
      this.setState("connected");
      for (const message of this.subscriptions.values()) this.sendNow(message);
      if (this.state !== "connected") return;
      // Remove messages before sending: successful reconnects must not replay old commands.
      const queued = this.outgoing.splice(0);
      for (let index = 0; index < queued.length; index++) {
        if (!this.sendNow(queued[index])) {
          this.outgoing.unshift(...queued.slice(index));
          break;
        }
      }
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket || this.disposed) return;
      const message = String(event.data);
      if (message === "unauthenticated") {
        this.setState("unauthenticated");
        this.socket = undefined;
        socket.close();
        return;
      }
      if (!this.listeners.size) this.incoming.push(message);
      else for (const listener of this.listeners) listener(message);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket || this.disposed) return;
      this.socket = undefined;
      if (event.code === 1008) this.setState("unauthenticated");
      else this.retry();
    };
    socket.onerror = () => {
      if (this.socket !== socket || this.disposed) return;
      this.socket = undefined;
      socket.close();
      this.retry();
    };
  }

  private retry() {
    if (this.disposed || this.state === "unauthenticated") return;
    this.setState("disconnected");
    if (this.timer !== undefined) return;
    // Reset backoff only after a stable connection, not a repeatedly flapping handshake.
    if (this.openedAt !== undefined && this.now() - this.openedAt >= 10_000)
      this.attempt = 0;
    this.openedAt = undefined;
    const ceiling = Math.min(30_000, 1000 * 2 ** this.attempt);
    const delay = ceiling / 2 + (this.random() * ceiling) / 2;
    this.attempt = Math.min(this.attempt + 1, 5);
    this.timer = this.schedule(() => {
      this.timer = undefined;
      this.connect();
    }, delay);
  }

  private sendNow(message: string) {
    if (this.socket?.readyState !== 1) return false;
    try {
      this.socket.send(message);
      return true;
    } catch {
      const socket = this.socket;
      this.socket = undefined;
      socket?.close();
      this.retry();
      return false;
    }
  }

  listen(listener: (message: string) => void) {
    this.listeners.add(listener);
    for (const message of this.incoming.splice(0)) listener(message);
    return () => this.listeners.delete(listener);
  }

  listenState(listener: (state: SocketState) => void) {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  send(message: string) {
    if (this.state === "connected" && this.sendNow(message)) return;
    if (!this.disposed && this.state !== "unauthenticated")
      this.outgoing.push(message);
  }

  subscribe(key: string, message: string) {
    if (this.subscriptions.get(key) === message) return;
    this.subscriptions.set(key, message);
    if (this.state === "connected") this.sendNow(message);
  }

  unsubscribe(key: string, message?: string) {
    if (this.subscriptions.delete(key) && message && this.state === "connected")
      this.sendNow(message);
  }

  reconnect() {
    if (this.disposed || this.state === "unauthenticated" || this.socket)
      return;
    if (this.timer !== undefined) this.cancel(this.timer);
    this.timer = undefined;
    this.connect();
  }

  dispose() {
    this.disposed = true;
    if (this.timer !== undefined) this.cancel(this.timer);
    this.timer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.subscriptions.clear();
    this.incoming = [];
    this.outgoing = [];
    this.setState("disconnected");
    this.listeners.clear();
    this.stateListeners.clear();
  }
}
