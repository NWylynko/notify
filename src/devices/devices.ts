import { Hono } from "hono";
import { sendNotification, setVapidDetails, WebPushError } from "web-push";
import { ENV } from "varlock/env";
import { sql } from "../database.ts";
import { recordNotification } from "../history/notificationHistory.ts";
import { isUuid } from "../apiKeys/apiKeys.ts";
import type { AccessEnv } from "../access/requireCloudflareAccess.ts";

setVapidDetails(ENV.VAPID_SUBJECT, ENV.VAPID_PUBLIC_KEY, ENV.VAPID_PRIVATE_KEY);

export type PushMessage = { title: string; body?: string; url?: string };

/**
 * Sends to every device the owner has registered (and nobody else's). A 404/410
 * from the push service means the subscription is dead (app removed, permission
 * revoked), so the device row is deleted. Every other failure is logged loudly
 * and counted, never swallowed.
 */
export async function pushToOwnerDevices(owner: string, message: PushMessage, source: string) {
  const devices = await sql`select id, name, endpoint, p256dh, auth from devices where owner = ${owner}`;
  const payload = JSON.stringify(message);
  const results = await Promise.all(
    devices.map(async (d) => {
      try {
        await sendNotification({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, payload, {
          TTL: 60 * 60 * 24,
          urgency: "high",
        });
        await sql`update devices set last_push_at = now() where id = ${d.id}`;
        return true;
      } catch (error) {
        const status = error instanceof WebPushError ? error.statusCode : undefined;
        console.error(
          "pushToOwnerDevices failed",
          JSON.stringify({ owner, device: d.name, status, error: String(error) }),
        );
        if (status === 404 || status === 410) {
          await sql`delete from devices where id = ${d.id}`;
          console.warn("pushToOwnerDevices removed gone device", JSON.stringify({ owner, device: d.name }));
        }
        return false;
      }
    }),
  );
  const sent = results.filter(Boolean).length;
  if (devices.length === 0) console.warn("pushToOwnerDevices: no devices registered", JSON.stringify({ owner }));
  const result = { sent, failed: results.length - sent };
  await recordNotification(owner, message, source, result);
  return result;
}

export const deviceAdminRoutes = new Hono<AccessEnv>()
  .get("/", async (c) => {
    const rows = await sql`
      select id, name, created_at, last_push_at
      from devices where owner = ${c.get("accessEmail")} order by created_at desc`;
    return c.json(rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastPushAt: r.last_push_at })));
  })
  .post("/", async (c) => {
    const { name, subscription } = await c.req.json().catch(() => ({}));
    const { endpoint, keys } = subscription ?? {};
    if (typeof endpoint !== "string" || !keys?.p256dh || !keys?.auth || typeof name !== "string")
      return c.json({ error: "name and a PushSubscription are required" }, 400);
    // Re-subscribing the same browser updates its keys rather than duplicating it.
    // A browser has one subscription, so whoever registers it last owns it.
    const [row] = await sql`
      insert into devices (owner, name, endpoint, p256dh, auth)
      values (${c.get("accessEmail")}, ${name}, ${endpoint}, ${keys.p256dh}, ${keys.auth})
      on conflict (endpoint) do update
        set owner = excluded.owner, name = excluded.name, p256dh = excluded.p256dh, auth = excluded.auth
      returning id`;
    return c.json({ id: row.id, name }, 201);
  })
  .delete("/:id", async (c) => {
    if (!isUuid(c.req.param("id"))) return c.json({ error: "not found" }, 404);
    const result = await sql`
      delete from devices where id = ${c.req.param("id")}::uuid and owner = ${c.get("accessEmail")}`;
    return result.count ? c.body(null, 204) : c.json({ error: "not found" }, 404);
  });
