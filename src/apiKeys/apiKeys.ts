import crypto from "node:crypto";
import { Hono } from "hono";
import { sql } from "../database.ts";

/** Keys are shown once at creation; only a SHA-256 hash is stored. */
const hashApiKey = (key: string) => crypto.createHash("sha256").update(key).digest("hex");

export async function createApiKey(name: string) {
  const key = `ntfy_${crypto.randomBytes(24).toString("base64url")}`;
  const [row] = await sql`
    insert into api_keys (name, key_hash, key_prefix)
    values (${name}, ${hashApiKey(key)}, ${key.slice(0, 9)})
    returning id`;
  return { id: row.id as string, key };
}

/** Returns the key's name when valid, and records the use. */
export async function verifyApiKey(authorizationHeader: string | undefined) {
  const key = authorizationHeader?.match(/^Bearer (.+)$/)?.[1];
  if (!key) return null;
  const [row] = await sql`
    update api_keys set last_used_at = now()
    where key_hash = ${hashApiKey(key)}
    returning name`;
  return (row?.name as string) ?? null;
}

export const apiKeyAdminRoutes = new Hono()
  .get("/", async (c) => {
    const rows = await sql`
      select id, name, key_prefix, created_at, last_used_at
      from api_keys order by created_at desc`;
    return c.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        keyPrefix: r.key_prefix,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
      })),
    );
  })
  .post("/", async (c) => {
    const { name } = await c.req.json().catch(() => ({}));
    if (typeof name !== "string" || !name.trim()) return c.json({ error: "name is required" }, 400);
    return c.json(await createApiKey(name.trim()), 201);
  })
  .delete("/:id", async (c) => {
    const result = await sql`delete from api_keys where id = ${c.req.param("id")}::uuid`;
    return result.count ? c.body(null, 204) : c.json({ error: "not found" }, 404);
  });
