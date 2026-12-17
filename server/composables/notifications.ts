import type { SerializeObject } from "nitropack";
import type { NotificationModel } from "~/prisma/client/models";

const ws = new WebSocketHandler("/api/v1/notifications/ws");

export const useNotifications = () =>
  useState<Array<SerializeObject<NotificationModel>>>(
    "notifications",
    () => [],
  );

ws.listen((e) => {
  const notification = JSON.parse(e) as SerializeObject<NotificationModel>;
  const notifications = useNotifications();
  const existing = notifications.value.findIndex(
    (entry) => entry.id === notification.id,
  );
  if (existing >= 0) notifications.value[existing] = notification;
  else notifications.value.push(notification);
});
