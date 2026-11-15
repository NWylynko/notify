import "varlock/auto-load";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { ENV } from "varlock/env";
import { ensureNotifySchema } from "./database.ts";
import { requireCloudflareAccess } from "./access/requireCloudflareAccess.ts";
import { apiKeyAdminRoutes } from "./apiKeys/apiKeys.ts";
import { deviceAdminRoutes, pushToAllDevices } from "./devices/devices.ts";
import { notifyRoutes } from "./notify/notifyRoutes.ts";

await ensureNotifySchema();

const admin = new Hono()
  .use(requireCloudflareAccess)
  .get("/config", (c) => c.json({ vapidPublicKey: ENV.VAPID_PUBLIC_KEY, email: c.get("accessEmail") }))
  .route("/keys", apiKeyAdminRoutes)
  .route("/devices", deviceAdminRoutes)
  .post("/test", async (c) =>
    c.json(await pushToAllDevices({ title: "Test notification", body: "Notifications are working." })),
  );

const app = new Hono()
  .get("/healthz", (c) => c.text("ok"))
  .route("/admin", admin)
  .route("/", notifyRoutes)
  .use("/*", serveStatic({ root: "./public" }));

app.onError((error, c) => {
  console.error("unhandled", c.req.method, c.req.path, error);
  return c.json({ error: "internal error" }, 500);
});

serve({ fetch: app.fetch, port: ENV.PORT }, ({ port }) => console.log(`notify listening on ${port}`));
