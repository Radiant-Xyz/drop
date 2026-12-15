import { defineClientEventHandler } from "~/server/internal/clients/event-handler";
import {
  subscribeClientEvents,
  type ClientLiveEvent,
} from "~/server/internal/clients/events";

const HEARTBEAT_INTERVAL_MS = 25_000;

/**
 * Authenticated Server-Sent Events stream pushing real-time version and
 * metadata notifications to connected desktop clients.
 */
export default defineClientEventHandler((h3) => {
  const res = h3.node.res;
  const req = h3.node.req;

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  res.write(": connected\n\n");

  const writeEvent = (event: ClientLiveEvent) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  const unsubscribe = subscribeClientEvents(writeEvent);
  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    res.write(": ping\n\n");
  }, HEARTBEAT_INTERVAL_MS);

  return new Promise<void>((resolve) => {
    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      resolve();
    };
    req.once("close", cleanup);
    res.once("close", cleanup);
  });
});
