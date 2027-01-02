// A notification can select a case but cannot supply a navigation destination.
function boardPath(data) {
  let id = typeof data?.case_id === "string" ? data.case_id : "";
  if (!id && typeof data?.target_path === "string" && data.target_path.startsWith("/")) {
    try {
      const path = new URL(data.target_path, self.location.origin);
      if (path.origin === self.location.origin) {
        if (path.pathname === "/board") id = path.searchParams.get("case") ?? "";
        else {
          const match = /^\/cases\/([^/]+)$/.exec(path.pathname);
          if (match) id = decodeURIComponent(match[1]);
        }
      }
    } catch {
      // Malformed notification target: use the board, never an external URL.
    }
  }
  return id.trim() ? `/board?${new URLSearchParams({ case: id }).toString()}` : "/board";
}

self.addEventListener("push", (event) => {
  let data = null;
  try {
    data = event.data?.json();
  } catch {
    // An empty or malformed payload still gets a user-visible notification.
  }
  event.waitUntil(
    self.registration.showNotification(
      typeof data?.title === "string" && data.title ? data.title : "通知",
      {
        body: typeof data?.body === "string" ? data.body : "",
        data: { target_path: boardPath(data) },
      },
    ),
  );
});

self.addEventListener("notificationclick", (event) => {
  const url = new URL(boardPath(event.notification.data), self.location.origin).href;
  event.notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const target = windows.find((client) => client.url === url);
      if (target) await target.focus();
      else await self.clients.openWindow(url);
    })(),
  );
});
