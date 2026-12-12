import type { NuxtError } from "#app";
import {
  ReconnectingWebSocket,
  type SocketState,
} from "../utils/reconnecting-websocket";

export type WebSocketCallback = (message: string) => void;
export type WebSocketErrorHandler = (error: NuxtError<unknown>) => void;

export class WebSocketHandler {
  private transport: ReconnectingWebSocket | undefined;
  private errorHandler: WebSocketErrorHandler | undefined;

  constructor(route: string) {
    if (import.meta.server) return;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const transport = new ReconnectingWebSocket(
      `${protocol}//${location.host}${route}`,
    );
    this.transport = transport;
    transport.listenState((state) => {
      if (state === "unauthenticated" && this.errorHandler) {
        this.errorHandler(
          createError({
            statusCode: 403,
            statusMessage: "Unable to connect to websocket - unauthenticated",
          }),
        );
      }
    });
    const reconnect = () => transport.reconnect();
    window.addEventListener("online", reconnect);
    if (import.meta.hot)
      import.meta.hot.dispose(() => {
        window.removeEventListener("online", reconnect);
        transport.dispose();
      });
  }

  error(handler: WebSocketErrorHandler) {
    this.errorHandler = handler;
  }
  listen(callback: WebSocketCallback) {
    return this.transport?.listen(callback) ?? (() => {});
  }
  listenState(callback: (state: SocketState) => void) {
    if (this.transport) return this.transport.listenState(callback);
    callback("connecting");
    return () => {};
  }
  send(message: string) {
    this.transport?.send(message);
  }
  subscribe(key: string, message: string) {
    this.transport?.subscribe(key, message);
  }
  unsubscribe(key: string, message?: string) {
    this.transport?.unsubscribe(key, message);
  }
}
