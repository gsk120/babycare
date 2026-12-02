const recommendationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

self.addEventListener("push", (event) => {
  let batchId;
  try {
    batchId = event.data?.json()?.batchId;
  } catch {
    return;
  }
  if (typeof batchId !== "string" || !recommendationId.test(batchId)) return;

  event.waitUntil(self.registration.showNotification("새 이유식 추천이 준비됐어요", {
    icon: "/web-app-icon-192.png",
    tag: `recommendation-${batchId}`,
    data: { batchId },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { batchId } = event.notification.data ?? {};
  if (typeof batchId !== "string" || !recommendationId.test(batchId)) return;

  const target = new URL(`/#recommendation/${batchId}`, self.location.origin);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      const url = new URL(client.url);
      if (url.origin !== target.origin || url.pathname !== target.pathname) continue;
      try {
        const opened = url.href === target.href ? client : await client.navigate(target.href);
        if (opened) return await opened.focus();
      } catch {}
    }
    return self.clients.openWindow(target.href);
  })());
});
