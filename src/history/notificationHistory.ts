import { Hono } from "hono";
import { sql } from "../database.ts";
import type { PushMessage } from "../devices/devices.ts";
import type { AccessEnv } from "../access/requireCloudflareAccess.ts";

/**
 * Every send, successful or not, so the app can show its owner what was pushed,
 * by whom, and how many devices it reached. `source` is "<key name> (api|mcp)"
 * or "test button".
 */
export async function recordNotification(
  owner: string,
  message: PushMessage,
  source: string,
  result: { sent: number; failed: number },
) {
  await sql`
    insert into notifications (owner, title, body, url, source, sent, failed)
    values (${owner}, ${message.title}, ${message.body ?? null}, ${message.url ?? null}, ${source},
            ${result.sent}, ${result.failed})`;
}

export const notificationHistoryAdminRoutes = new Hono<AccessEnv>().get("/", async (c) => {
  const rows = await sql`
    select id, title, body, url, source, sent, failed, created_at
    from notifications where owner = ${c.get("accessEmail")} order by created_at desc limit 100`;
  return c.json(
    rows.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      url: r.url,
      source: r.source,
      sent: r.sent,
      failed: r.failed,
      createdAt: r.created_at,
    })),
  );
});
