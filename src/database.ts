import postgres from "postgres";
import { ENV } from "varlock/env";

export const sql = postgres(ENV.DATABASE_URL, { onnotice: () => {} });

/**
 * Two tables, created idempotently at boot. If the schema ever needs to change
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
      name text not null,
      key_hash text not null unique,
      key_prefix text not null,
      created_at timestamptz not null default now(),
      last_used_at timestamptz
    )`;
    await sql`
    create table if not exists devices (
      id uuid primary key default gen_random_uuid(),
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
        title text not null,
        body text,
        url text,
        source text not null,
        sent integer not null,
        failed integer not null,
        created_at timestamptz not null default now()
      )`;
    await sql`create index if not exists notifications_created_at on notifications (created_at desc)`;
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
        redirect_uri text not null,
        code_challenge text not null,
        expires_at timestamptz not null
      )`;
  });
}
