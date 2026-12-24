import "varlock/auto-load";
import fs from "node:fs";
import crypto from "node:crypto";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { ENV } from "varlock/env";
import { ensureNotifySchema } from "./database.ts";
import { requireCloudflareAccess, type AccessEnv } from "./access/requireCloudflareAccess.ts";
import { apiKeyAdminRoutes } from "./apiKeys/apiKeys.ts";
import { deviceAdminRoutes, pushToOwnerDevices } from "./devices/devices.ts";
import { notifyRoutes } from "./notify/notifyRoutes.ts";
import { oauthRoutes } from "./oauth/oauth.ts";
import { notificationHistoryAdminRoutes } from "./history/notificationHistory.ts";
import { exitCleanlyOnSigterm, stoppingSignal } from "./shutdown.ts";

await ensureNotifySchema();

const admin = new Hono<AccessEnv>()
  .use(requireCloudflareAccess)
  .get("/config", (c) => c.json({ vapidPublicKey: ENV.VAPID_PUBLIC_KEY, email: c.get("accessEmail") }))
  .route("/keys", apiKeyAdminRoutes)
  .route("/devices", deviceAdminRoutes)
  .route("/notifications", notificationHistoryAdminRoutes)
  .post("/test", async (c) =>
    c.json(
      await pushToOwnerDevices(
        c.get("accessEmail"),
        { title: "Test notification", body: "Notifications are working." },
        "test button",
      ),
    ),
  );

/**
 * Cloudflare's edge and browsers both cache .js by heuristic when there is no
 * Cache-Control, which once hid a whole deploy behind a stale app.js. So every
 * page asset is revalidated (no-cache), and the page loads app.js by content hash.
 */
const appScriptVersion = crypto
  .createHash("sha256")
  .update(fs.readFileSync("public/app.js"))
  .digest("hex")
  .slice(0, 12);
const indexHtml = fs
  .readFileSync("public/index.html", "utf8")
  .replace('src="/app.js"', `src="/app.js?v=${appScriptVersion}"`);
if (!indexHtml.includes(appScriptVersion)) throw new Error("index.html no longer loads /app.js; update the versioning");

/** The commit the image was built from; unset outside a published image. */
const version = ENV.GIT_SHA?.slice(0, 7) || "dev";

const app = new Hono()
  // Tells clients not to reuse a connection that a stopping server is about to close.
  .use(async (c, next) => {
    await next();
    if (stoppingSignal.aborted) c.header("Connection", "close");
  })
  .get("/healthz", (c) => c.json({ status: "ok", version }))
  .route("/admin", admin)
  .route("/", oauthRoutes)
  .route("/", notifyRoutes)
  .use("/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-cache");
  })
  .get("/", (c) => c.html(indexHtml))
  .get("/index.html", (c) => c.html(indexHtml))
  .use("/*", serveStatic({ root: "./public" }));

app.onError((error, c) => {
  console.error("unhandled", c.req.method, c.req.path, error);
  return c.json({ error: "internal error" }, 500);
});

const server = serve({ fetch: app.fetch, port: ENV.PORT }, ({ port }) => console.log(`notify listening on ${port}`));
exitCleanlyOnSigterm(server);
