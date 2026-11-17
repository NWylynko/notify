/**
 * OAuth 2.1 for MCP clients (the MCP authorization spec): discovery documents,
 * dynamic client registration, an approve page, and a PKCE code exchange.
 *
 * The approve page sits behind Cloudflare Access, so "signing in" means passing
 * Access and tapping Approve. The access token issued is an ordinary API key
 * named "<client> (oauth)", owned by whoever approved it, so it shows up — and
 * is revoked — in their app like any other key, and notifies only their devices. Tokens do not expire, so there is no refresh grant.
 *
 * Edge routing: /.well-known/*, /oauth/register and /oauth/token must be in the
 * Access Bypass app; /oauth/authorize must NOT be.
 */
import crypto from "node:crypto";
import { Hono } from "hono";
import { ENV } from "varlock/env";
import { sql } from "../database.ts";
import { createApiKey } from "../apiKeys/apiKeys.ts";
import { requireCloudflareAccess, type AccessEnv } from "../access/requireCloudflareAccess.ts";

const issuer = ENV.PUBLIC_URL.replace(/\/$/, "");
export const mcpResourceMetadataUrl = `${issuer}/.well-known/oauth-protected-resource/mcp`;

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest();
const isWebUrl = (value: unknown) =>
  typeof value === "string" && URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const protectedResourceMetadata = {
  resource: `${issuer}/mcp`,
  authorization_servers: [issuer],
  bearer_methods_supported: ["header"],
  resource_name: "notify",
};

type AuthorizeRequest = {
  client: { id: string; name: string };
  redirectUri: string;
  codeChallenge: string;
  state: string | undefined;
};

/** Validates an authorization request. Bad client/redirect never redirects (it could be anyone's URL). */
async function readAuthorizeRequest(query: Record<string, string>): Promise<AuthorizeRequest | string> {
  if (query.response_type !== "code") return "response_type must be code";
  if (!query.code_challenge || query.code_challenge_method !== "S256") return "PKCE with S256 is required";
  if (!/^[0-9a-f-]{36}$/.test(query.client_id ?? "")) return "unknown client_id";
  const [client] = await sql`select id, name, redirect_uris from oauth_clients where id = ${query.client_id}::uuid`;
  if (!client) return "unknown client_id";
  if (!client.redirect_uris.includes(query.redirect_uri)) return "redirect_uri is not registered for this client";
  return {
    client: { id: client.id, name: client.name },
    redirectUri: query.redirect_uri,
    codeChallenge: query.code_challenge,
    state: query.state,
  };
}

function authorizePage(request: AuthorizeRequest, email: string) {
  const name = escapeHtml(request.client.name);
  const destination = escapeHtml(new URL(request.redirectUri).host);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow ${name}?</title>
<style>
  :root { --bg:#f4f5f8; --card:#fff; --text:#16181d; --muted:#6b7280; --accent:#2b59c3; --border:#e3e5ea; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1115; --card:#181b21; --text:#eceef2; --muted:#9aa0ab; --accent:#5b83e0; --border:#2a2e36; } }
  body { margin:0; font:16px/1.45 -apple-system, system-ui, sans-serif; background:var(--bg); color:var(--text); padding:16px; }
  main { max-width:420px; margin:10vh auto 0; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px; }
  h1 { font-size:20px; margin:0 0 8px; } p { margin:0 0 12px; } .muted { color:var(--muted); font-size:14px; }
  form { display:flex; gap:8px; margin-top:16px; }
  button { font:inherit; font-weight:600; border:0; border-radius:10px; padding:10px 14px; background:var(--accent); color:#fff; flex:1; }
  button[value=deny] { background:transparent; color:var(--accent); border:1px solid var(--border); }
</style></head>
<body><main>
  <h1>Allow <strong>${name}</strong> to send you notifications?</h1>
  <p class="muted">It gets an API key you can revoke any time in Notify. The sign-in completes at ${destination}.</p>
  <p class="muted">Signed in as ${escapeHtml(email)}</p>
  <form method="post"><button name="decision" value="deny">Deny</button><button name="decision" value="approve">Approve</button></form>
</main></body></html>`;
}

function oauthError(error: string, description: string) {
  return { error, error_description: description };
}

const authorize = new Hono<AccessEnv>()
  .use(requireCloudflareAccess)
  .get("/", async (c) => {
    const request = await readAuthorizeRequest(c.req.query());
    if (typeof request === "string") return c.text(`Invalid authorization request: ${request}`, 400);
    return c.html(authorizePage(request, c.get("accessEmail")));
  })
  .post("/", async (c) => {
    // A form POST from any other site would ride the Access cookie; only our own page may approve.
    if (c.req.header("origin") !== issuer) return c.text("Cross-site approval refused", 403);
    const request = await readAuthorizeRequest(c.req.query());
    if (typeof request === "string") return c.text(`Invalid authorization request: ${request}`, 400);

    const redirect = new URL(request.redirectUri);
    if (request.state) redirect.searchParams.set("state", request.state);
    redirect.searchParams.set("iss", issuer);

    const { decision } = await c.req.parseBody();
    if (decision !== "approve") {
      redirect.searchParams.set("error", "access_denied");
      return c.redirect(redirect.href, 302);
    }
    const code = crypto.randomBytes(32).toString("base64url");
    await sql`
      insert into oauth_codes (code_hash, client_id, owner, redirect_uri, code_challenge, expires_at)
      values (${sha256(code).toString("hex")}, ${request.client.id}, ${c.get("accessEmail")}, ${request.redirectUri},
              ${request.codeChallenge}, now() + interval '5 minutes')`;
    console.log("oauth approved", JSON.stringify({ client: request.client.name, by: c.get("accessEmail") }));
    redirect.searchParams.set("code", code);
    return c.redirect(redirect.href, 302);
  });

export const oauthRoutes = new Hono()
  .get("/.well-known/oauth-protected-resource", (c) => c.json(protectedResourceMetadata))
  .get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(protectedResourceMetadata))
  .get("/.well-known/oauth-authorization-server", (c) =>
    c.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    }),
  )
  .post("/oauth/register", async (c) => {
    const metadata = await c.req.json().catch(() => null);
    const redirectUris = metadata?.redirect_uris;
    if (!Array.isArray(redirectUris) || !redirectUris.length || !redirectUris.every(isWebUrl))
      return c.json(oauthError("invalid_redirect_uri", "redirect_uris must be http(s) URLs"), 400);
    const name =
      typeof metadata.client_name === "string" && metadata.client_name.trim()
        ? metadata.client_name.trim().slice(0, 80)
        : "MCP client";
    const [client] = await sql`
      insert into oauth_clients (name, redirect_uris) values (${name}, ${redirectUris}) returning id, created_at`;
    console.log("oauth client registered", JSON.stringify({ name }));
    return c.json(
      {
        ...metadata,
        client_id: client.id,
        client_id_issued_at: Math.floor(new Date(client.created_at).getTime() / 1000),
        client_name: name,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  })
  .route("/oauth/authorize", authorize)
  .post("/oauth/token", async (c) => {
    const body = (await c.req.parseBody()) as Record<string, string>;
    if (body.grant_type !== "authorization_code")
      return c.json(oauthError("unsupported_grant_type", "only authorization_code is supported"), 400);
    if (!body.code || !body.code_verifier)
      return c.json(oauthError("invalid_request", "code and code_verifier are required"), 400);

    // Single use: the row is deleted whether or not the rest checks out.
    const [grant] = await sql`
      delete from oauth_codes
      where code_hash = ${sha256(body.code).toString("hex")} and expires_at > now()
      returning client_id, owner, redirect_uri, code_challenge`;
    const verifierMatches = grant && sha256(body.code_verifier).toString("base64url") === grant.code_challenge;
    if (!grant || !verifierMatches || grant.client_id !== body.client_id || grant.redirect_uri !== body.redirect_uri) {
      console.warn("oauth token refused", JSON.stringify({ found: Boolean(grant), verifierMatches }));
      return c.json(oauthError("invalid_grant", "authorization code is invalid, expired or already used"), 400);
    }

    const [client] = await sql`select name from oauth_clients where id = ${grant.client_id}`;
    const { key } = await createApiKey(grant.owner, `${client.name} (oauth)`);
    return c.json({ access_token: key, token_type: "Bearer" });
  });
