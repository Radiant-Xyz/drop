import { EventEmitter } from "node:events";

export type ClientLiveEvent =
  | {
      type: "version_available";
      gameId: string;
      versionId?: string;
    }
  | {
      type: "game_updated";
      gameId: string;
    };

const bus = new EventEmitter();
bus.setMaxListeners(0);

const EVENT_NAME = "client-event";

export function broadcastClientEvent(event: ClientLiveEvent): void {
  bus.emit(EVENT_NAME, event);
}

export function subscribeClientEvents(
  listener: (event: ClientLiveEvent) => void,
): () => void {
  bus.on(EVENT_NAME, listener);
  return () => {
    bus.off(EVENT_NAME, listener);
  };
}
