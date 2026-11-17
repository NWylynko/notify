import postgres from "postgres";
import { ENV } from "varlock/env";

export const sql = postgres(ENV.DATABASE_URL, { onnotice: () => {} });

/**
 * Rows that predate multi-user support had no owner; they were Nick's, so the
 * one-time backfill below gives them to this Access email.
 */
const LEGACY_OWNER = "nick@wylynko.com";

/**
 * Tables created idempotently at boot. If the schema ever needs to change
 * shape (not just grow), that is the moment to adopt a migrations tool.
 *
 * Concurrent `create table if not exists` can still collide in Postgres (two
 * replicas booting together), so the whole thing runs under an advisory lock.
 */
export async function ensureNotifySchema() {
  await sql.begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(hashtext('notify-schema'))`;
    await sql`
    create table if not exists api_keys (
      id uuid primary key default gen_random_uuid(),
      owner text not null,
      name text not null,
      key_hash text not null unique,
      key_prefix text not null,
      created_at timestamptz not null default now(),
      last_used_at timestamptz
    )`;
    await sql`
    create table if not exists devices (
      id uuid primary key default gen_random_uuid(),
      owner text not null,
      name text not null,
      endpoint text not null unique,
      p256dh text not null,
      auth text not null,
      created_at timestamptz not null default now(),
      last_push_at timestamptz
    )`;
    await sql`
      create table if not exists notifications (
        id uuid primary key default gen_random_uuid(),
        owner text not null,
        title text not null,
        body text,
        url text,
        source text not null,
        sent integer not null,
        failed integer not null,
        created_at timestamptz not null default now()
      )`;
    await sql`
      create table if not exists oauth_clients (
        id uuid primary key default gen_random_uuid(),
        name text not null,
        redirect_uris text[] not null,
        created_at timestamptz not null default now()
      )`;
    await sql`
      create table if not exists oauth_codes (
        code_hash text primary key,
        client_id uuid not null references oauth_clients (id) on delete cascade,
        owner text not null,
        redirect_uri text not null,
        code_challenge text not null,
        expires_at timestamptz not null
      )`;

    // Multi-user: every row belongs to an Access email. Idempotent, so it is a
    // no-op on fresh databases and after the first boot of an old one.
    for (const table of ["api_keys", "devices", "notifications", "oauth_codes"]) {
      await sql`alter table ${sql(table)} add column if not exists owner text`;
      await sql`update ${sql(table)} set owner = ${LEGACY_OWNER} where owner is null`;
      await sql`alter table ${sql(table)} alter column owner set not null`;
    }
    await sql`drop index if exists notifications_created_at`;
    await sql`create index if not exists notifications_owner_created_at on notifications (owner, created_at desc)`;
    await sql`create index if not exists devices_owner on devices (owner)`;
    await sql`create index if not exists api_keys_owner on api_keys (owner)`;
  });
}
