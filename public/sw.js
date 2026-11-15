// iOS requires every push to show a notification, so never return early.
self.addEventListener("push", (event) => {
  let message = { title: "Notify", body: "" };
  try {
    message = event.data.json();
  } catch {
    message.body = event.data ? event.data.text() : "";
  }
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      icon: "/icon-192.png",
      data: { url: message.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url;
  event.waitUntil(url ? clients.openWindow(url) : clients.openWindow("/"));
});
