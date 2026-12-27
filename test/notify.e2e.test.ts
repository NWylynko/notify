/**
 * End-to-end: boots the real server (node src/server.ts) against a real
 * Postgres, with two stand-ins for the outside world:
 *
 * - a fake Cloudflare Access team domain serving a JWKS, so admin requests carry
 *   a genuinely signed Cf-Access-Jwt-Assertion (same verification path as prod)
 * - a fake Web Push service that receives what the server sends and decrypts it
 *   with the subscription's private key, exactly as Apple/Google would
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { generateVAPIDKeys } from "web-push";
// @ts-expect-error http_ece ships no types
import ece from "http_ece";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { startTestDatabase } from "./testDatabase.ts";

const ACCESS_AUD = "test-access-aud";
const GIT_SHA = "0123456789abcdef0123456789abcdef01234567";

type ReceivedPush = { path: string; headers: http.IncomingHttpHeaders; payload: any };

let baseUrl: string;
let startServer: () => Promise<{ url: string; process: ChildProcess }>;
let fakePushUrl: string;
let accessTeamDomain: string;
let signAccessJwt: (email: string, aud?: string) => Promise<string>;
const received: ReceivedPush[] = [];
const goneEndpoints = new Set<string>();
/** The push service answers these paths only once the promise resolves, so a send can be kept running. */
const heldEndpoints = new Map<string, Promise<void>>();
const devicePrivateKeys = new Map<string, { ecdh: crypto.ECDH; auth: Buffer }>();
const stopFns: Array<() => Promise<void> | void> = [];

async function listen(handler: http.RequestListener, tls?: { key: Buffer; cert: Buffer }) {
  const s = (tls ? https.createServer(tls, handler) : http.createServer(handler)).listen(0, "127.0.0.1");
  await once(s, "listening");
  stopFns.push(() => new Promise<void>((r) => s.close(() => r())));
  return `${tls ? "https" : "http"}://127.0.0.1:${(s.address() as any).port}`;
}

/** web-push only speaks HTTPS, so the fake push service gets a self-signed cert the server is told to trust. */
function selfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-test-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      `${dir}/key.pem`,
      "-out",
      `${dir}/cert.pem`,
    ],
    { stdio: "ignore" },
  );
  stopFns.push(() => fs.rmSync(dir, { recursive: true }));
  return {
    key: fs.readFileSync(`${dir}/key.pem`),
    cert: fs.readFileSync(`${dir}/cert.pem`),
    certPath: `${dir}/cert.pem`,
  };
}

before(async () => {
  const databaseUrl = await startTestDatabase(stopFns);

  // Fake Cloudflare Access
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" };
  accessTeamDomain = await listen((req, res) => {
    if (req.url === "/cdn-cgi/access/certs") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    res.writeHead(404).end();
  });
  signAccessJwt = (email, aud = ACCESS_AUD) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuer(accessTeamDomain)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

  // Fake push service
  const tls = selfSignedCert();
  fakePushUrl = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const path = req.url!;
      if (goneEndpoints.has(path)) return res.writeHead(410).end();
      const keys = devicePrivateKeys.get(path)!;
      const plain = ece.decrypt(Buffer.concat(chunks), {
        version: "aes128gcm",
        privateKey: keys.ecdh,
        authSecret: keys.auth.toString("base64url"),
      });
      received.push({ path, headers: req.headers, payload: JSON.parse(plain.toString()) });
      await heldEndpoints.get(path);
      res.writeHead(201).end();
    });
  }, tls);

  const vapid = generateVAPIDKeys();
  startServer = async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const url = `http://127.0.0.1:${port}`;
    const server = spawn(process.execPath, ["src/server.ts"], {
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: databaseUrl,
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:test@example.com",
        CF_ACCESS_TEAM_DOMAIN: accessTeamDomain,
        CF_ACCESS_AUD: ACCESS_AUD,
        PUBLIC_URL: url,
        GIT_SHA,
        NODE_EXTRA_CA_CERTS: tls.certPath,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    stopFns.push(() => {
      server.kill("SIGKILL");
    });
    // Wait for the server's own "listening" log line rather than polling.
    await new Promise<void>((resolve, reject) => {
      server.on("exit", (code) => reject(new Error(`server exited ${code}`)));
      server.stdout!.on("data", (d: Buffer) => {
        process.stdout.write(d);
        if (d.toString().includes("notify listening")) resolve();
      });
    });
    return { url, process: server };
  };
  baseUrl = (await startServer()).url;
});

after(async () => {
  for (const stop of stopFns.reverse()) await stop();
});

const NICK = "nick@example.com";
const PARTNER = "partner@example.com";

/** An admin request as the given Access user (Nick unless stated). */
async function admin(path: string, init: RequestInit = {}, as = NICK) {
  return fetch(baseUrl + path, {
    ...init,
    headers: {
      "content-type": "application/json",
      "cf-access-jwt-assertion": await signAccessJwt(as),
      ...(init.headers as any),
    },
  });
}

async function registerFakeDevice(name: string, as = NICK) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const path = `/push/${crypto.randomUUID()}`;
  devicePrivateKeys.set(path, { ecdh, auth });
  const res = await admin(
    "/admin/devices",
    {
      method: "POST",
      body: JSON.stringify({
        name,
        subscription: {
          endpoint: fakePushUrl + path,
          keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
        },
      }),
    },
    as,
  );
  assert.equal(res.status, 201);
  return { path, ...(await res.json()) };
}

async function createApiKey(name: string, as = NICK): Promise<{ id: string; key: string }> {
  const res = await admin("/admin/keys", { method: "POST", body: JSON.stringify({ name }) }, as);
  assert.equal(res.status, 201);
  return res.json();
}

function notify(key: string, body: unknown) {
  return fetch(baseUrl + "/api/notify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

test("/healthz reports the short commit the image was built from, without auth", async () => {
  const res = await fetch(baseUrl + "/healthz");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /^application\/json/);
  assert.deepEqual(await res.json(), { status: "ok", version: GIT_SHA.slice(0, 7) });
});

test("serves the installable web app without auth (Access guards it at the edge)", async () => {
  const html = await fetch(baseUrl + "/");
  assert.equal(html.status, 200);
  assert.match(await html.text(), /rel="manifest"/);
  const manifest = await (await fetch(baseUrl + "/manifest.webmanifest")).json();
  assert.equal(manifest.display, "standalone");
  const sw = await fetch(baseUrl + "/sw.js");
  assert.match(await sw.text(), /addEventListener\("push"/);
  assert.equal((await fetch(baseUrl + "/icon-512.png")).headers.get("content-type"), "image/png");
});

test("a deploy is never hidden by a cached app.js (browser or Cloudflare edge)", async () => {
  const page = await fetch(baseUrl + "/");
  assert.equal(page.headers.get("cache-control"), "no-cache");
  const scriptSrc = (await page.text()).match(/src="(\/app\.js\?v=[0-9a-f]{12})"/)?.[1];
  assert.ok(scriptSrc, "app.js is referenced with a content-hash version");

  const script = await fetch(baseUrl + scriptSrc);
  assert.equal(script.status, 200);
  assert.equal(script.headers.get("cache-control"), "no-cache");
  const expected = crypto
    .createHash("sha256")
    .update(await script.text())
    .digest("hex")
    .slice(0, 12);
  assert.equal(scriptSrc, `/app.js?v=${expected}`, "the version is the hash of what is served");

  for (const path of ["/sw.js", "/manifest.webmanifest"])
    assert.equal((await fetch(baseUrl + path)).headers.get("cache-control"), "no-cache", path);
});

test("admin endpoints require a valid Cloudflare Access JWT", async () => {
  assert.equal((await fetch(baseUrl + "/admin/keys")).status, 401);
  const wrongAud = await fetch(baseUrl + "/admin/keys", {
    headers: { "cf-access-jwt-assertion": await signAccessJwt("x@example.com", "someone-else") },
  });
  assert.equal(wrongAud.status, 401);
  assert.equal((await admin("/admin/keys")).status, 200);
});

test("an API key notifies every registered device, end to end through Web Push", async () => {
  const phone = await registerFakeDevice("iPhone");
  const mac = await registerFakeDevice("MacBook");
  const { key } = await createApiKey("e2e");

  const res = await notify(key, { title: "Deploy finished", body: "main is live", url: "https://example.com/x" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sent: 2, failed: 0 });

  for (const device of [phone, mac]) {
    const push = received.find((p) => p.path === device.path);
    assert.ok(push, `push reached ${device.name}`);
    assert.deepEqual(push.payload, { title: "Deploy finished", body: "main is live", url: "https://example.com/x" });
    assert.match(String(push.headers.authorization), /^vapid t=.+, k=.+/);
  }

  const keys = await (await admin("/admin/keys")).json();
  const listed = keys.find((k: any) => k.name === "e2e");
  assert.ok(listed.lastUsedAt, "last use is recorded");
  assert.equal(listed.key, undefined, "the secret is never listed");
});

test("rejects missing, unknown and revoked API keys, and bad payloads", async () => {
  assert.equal((await notify("", { title: "x" })).status, 401);
  assert.equal((await notify("ntfy_nope", { title: "x" })).status, 401);

  const { id, key } = await createApiKey("short-lived");
  assert.equal((await notify(key, {})).status, 400);
  assert.equal((await admin(`/admin/keys/${id}`, { method: "DELETE" })).status, 204);
  assert.equal((await notify(key, { title: "x" })).status, 401);
});

test("the MCP server exposes a send_notification tool behind the same API keys", async () => {
  const device = await registerFakeDevice("mcp-phone");
  const { key } = await createApiKey("mcp");

  const unauthorized = await fetch(baseUrl + "/mcp", { method: "POST" });
  assert.equal(unauthorized.status, 401);

  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name),
    ["send_notification"],
  );

  const result: any = await client.callTool({
    name: "send_notification",
    arguments: { title: "From MCP", body: "hello" },
  });
  assert.match(result.content[0].text, /Sent to \d+ device/);
  await client.close();

  const push = received.find((p) => p.path === device.path);
  assert.deepEqual(push?.payload, { title: "From MCP", body: "hello" });
});

test("a device the push service reports gone is removed", async () => {
  const device = await registerFakeDevice("old-phone");
  goneEndpoints.add(device.path);
  const { key } = await createApiKey("gone");

  const res = await (await notify(key, { title: "anyone there?" })).json();
  assert.ok(res.failed >= 1);

  const devices = await (await admin("/admin/devices")).json();
  assert.ok(!devices.some((d: any) => d.id === device.id), "gone device deleted");
});

test("the test-notification button pushes to all devices", async () => {
  const device = await registerFakeDevice("test-button");
  const res = await admin("/admin/test", { method: "POST" });
  assert.equal(res.status, 200);
  assert.ok(received.some((p) => p.path === device.path && p.payload.title === "Test notification"));
});

test("every send is recorded in the notification history, newest first, with its source", async () => {
  await registerFakeDevice("history-phone");
  const { key } = await createApiKey("history-key");
  const mcpSend = await fetch(baseUrl + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "send_notification", arguments: { title: "History via MCP" } },
    }),
  });
  assert.equal(mcpSend.status, 200);
  await mcpSend.text();
  await notify(key, { title: "History via API", body: "first", url: "https://example.com/h" });
  await admin("/admin/test", { method: "POST" });

  assert.equal((await fetch(baseUrl + "/admin/notifications")).status, 401, "history is admin-only");
  const history = await (await admin("/admin/notifications")).json();

  const [newest, previous, oldest] = history;
  assert.equal(newest.title, "Test notification");
  assert.equal(newest.source, "test button");
  assert.match(newest.createdAt, /^\d{4}-/);
  assert.deepEqual(
    { title: previous.title, body: previous.body, url: previous.url, source: previous.source },
    { title: "History via API", body: "first", url: "https://example.com/h", source: "history-key (api)" },
  );
  assert.ok(previous.sent >= 1);
  assert.equal(typeof previous.failed, "number");
  assert.deepEqual(
    { title: oldest.title, source: oldest.source },
    { title: "History via MCP", source: "history-key (mcp)" },
    "MCP sends are recorded with their key name",
  );
});

/** The MCP SDK's own OAuth client, with an in-memory store and a fake loopback redirect. */
function inMemoryOAuthProvider(clientName: string) {
  const saved: { client?: any; tokens?: any; verifier?: string; authorizationUrl?: URL } = {};
  const provider: OAuthClientProvider = {
    redirectUrl: "http://127.0.0.1:1/callback",
    clientMetadata: {
      client_name: clientName,
      redirect_uris: ["http://127.0.0.1:1/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => "state-123",
    clientInformation: () => saved.client,
    saveClientInformation: (client) => void (saved.client = client),
    tokens: () => saved.tokens,
    saveTokens: (tokens) => void (saved.tokens = tokens),
    redirectToAuthorization: (url) => void (saved.authorizationUrl = url),
    saveCodeVerifier: (verifier) => void (saved.verifier = verifier),
    codeVerifier: () => saved.verifier!,
  };
  return { provider, saved };
}

/** Plays the browser: loads the approve page through Access, submits it, returns the redirect. */
async function approveInBrowser(authorizationUrl: URL, as = NICK) {
  const page = await admin(authorizationUrl.pathname + authorizationUrl.search, { method: "GET" }, as);
  assert.equal(page.status, 200);
  const html = await page.text();
  const res = await admin(
    authorizationUrl.pathname + authorizationUrl.search,
    {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
      body: "decision=approve",
    },
    as,
  );
  assert.equal(res.status, 302);
  return { html, redirect: new URL(res.headers.get("location")!) };
}

test("MCP clients can sign in with OAuth: discovery, registration, Access-gated approval, PKCE", async () => {
  const device = await registerFakeDevice("oauth-phone");

  const challenge = await fetch(baseUrl + "/mcp", { method: "POST" });
  assert.equal(challenge.status, 401);
  assert.match(
    String(challenge.headers.get("www-authenticate")),
    new RegExp(`resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`),
  );

  const { provider, saved } = inMemoryOAuthProvider("oauth-e2e-client");
  const firstAttempt = new Client({ name: "oauth-e2e", version: "1.0.0" });
  await assert.rejects(
    firstAttempt.connect(new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), { authProvider: provider })),
    UnauthorizedError,
  );
  assert.ok(saved.client?.client_id, "dynamically registered");
  assert.ok(saved.authorizationUrl, "sent to the authorization page");

  const unauthenticated = await fetch(saved.authorizationUrl);
  assert.equal(unauthenticated.status, 401, "the approve page needs Cloudflare Access");

  const crossSite = await admin(saved.authorizationUrl.pathname + saved.authorizationUrl.search, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
    body: "decision=approve",
  });
  assert.equal(crossSite.status, 403, "approval must come from our own page");

  const { html, redirect } = await approveInBrowser(saved.authorizationUrl);
  assert.match(html, /oauth-e2e-client/);
  assert.equal(redirect.origin + redirect.pathname, "http://127.0.0.1:1/callback");
  assert.equal(redirect.searchParams.get("state"), "state-123");
  assert.equal(redirect.searchParams.get("iss"), baseUrl);
  const code = redirect.searchParams.get("code")!;

  const transport = new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), { authProvider: provider });
  await transport.finishAuth(code);
  assert.ok(saved.tokens?.access_token);

  const client = new Client({ name: "oauth-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), { authProvider: provider }));
  await client.callTool({ name: "send_notification", arguments: { title: "Via OAuth" } });
  await client.close();
  assert.ok(received.some((p) => p.path === device.path && p.payload.title === "Via OAuth"));

  const reuse = await fetch(baseUrl + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: saved.verifier!,
      client_id: saved.client.client_id,
      redirect_uri: "http://127.0.0.1:1/callback",
    }),
  });
  assert.equal(reuse.status, 400, "codes are single-use");
  assert.equal((await reuse.json()).error, "invalid_grant");

  const keys = await (await admin("/admin/keys")).json();
  assert.ok(
    keys.some((k: any) => k.name === "oauth-e2e-client (oauth)"),
    "each sign-in is a revocable key in the app",
  );
});

test("OAuth token exchange rejects a wrong PKCE verifier", async () => {
  const { provider, saved } = inMemoryOAuthProvider("pkce-check");
  await assert.rejects(
    new Client({ name: "x", version: "1" }).connect(
      new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), { authProvider: provider }),
    ),
    UnauthorizedError,
  );
  const { redirect } = await approveInBrowser(saved.authorizationUrl!);
  const res = await fetch(baseUrl + "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: redirect.searchParams.get("code")!,
      code_verifier: "not-the-verifier-not-the-verifier-not-the-verifier",
      client_id: saved.client.client_id,
      redirect_uri: "http://127.0.0.1:1/callback",
    }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_grant");
});

test("each Access user has their own devices, keys and history; a key only reaches its owner's devices", async () => {
  const nickPhone = await registerFakeDevice("nick-isolation-phone");
  const partnerPhone = await registerFakeDevice("partner-phone", PARTNER);
  const nickKey = await createApiKey("nick-isolation-key");
  const partnerKey = await createApiKey("partner-key", PARTNER);

  const partnerSend = await (await notify(partnerKey.key, { title: "For partner" })).json();
  assert.deepEqual(partnerSend, { sent: 1, failed: 0 }, "only the partner's one device");
  assert.ok(received.some((p) => p.path === partnerPhone.path && p.payload.title === "For partner"));
  assert.ok(!received.some((p) => p.path === nickPhone.path && p.payload.title === "For partner"));

  await notify(nickKey.key, { title: "For Nick" });
  assert.ok(received.some((p) => p.path === nickPhone.path && p.payload.title === "For Nick"));
  assert.ok(!received.some((p) => p.path === partnerPhone.path && p.payload.title === "For Nick"));

  const partnerDevices = await (await admin("/admin/devices", {}, PARTNER)).json();
  assert.deepEqual(
    partnerDevices.map((d: any) => d.id),
    [partnerPhone.id],
  );
  assert.ok(!(await (await admin("/admin/devices")).json()).some((d: any) => d.id === partnerPhone.id));

  const partnerKeys = await (await admin("/admin/keys", {}, PARTNER)).json();
  assert.deepEqual(
    partnerKeys.map((k: any) => k.name),
    ["partner-key"],
  );

  const partnerHistory = await (await admin("/admin/notifications", {}, PARTNER)).json();
  assert.deepEqual(
    partnerHistory.map((h: any) => h.title),
    ["For partner"],
  );
  assert.ok(!(await (await admin("/admin/notifications")).json()).some((h: any) => h.title === "For partner"));

  // Neither can remove the other's things.
  assert.equal((await admin(`/admin/devices/${nickPhone.id}`, { method: "DELETE" }, PARTNER)).status, 404);
  assert.equal((await admin(`/admin/keys/${nickKey.id}`, { method: "DELETE" }, PARTNER)).status, 404);
  assert.equal((await notify(nickKey.key, { title: "still works" })).status, 200);

  // The test button only reaches the caller's devices.
  const test = await (await admin("/admin/test", { method: "POST" }, PARTNER)).json();
  assert.deepEqual(test, { sent: 1, failed: 0 });

  const config = await (await admin("/admin/config", {}, "Partner@Example.com")).json();
  assert.equal(config.email, PARTNER, "emails are normalised, so case never splits an account");
});

test("an OAuth sign-in creates a key owned by whoever approved it", async () => {
  // A user of its own, so the number of devices doesn't depend on the other tests.
  const approver = "approver@example.com";
  const phone = await registerFakeDevice("approver-phone", approver);
  await registerFakeDevice("approver-laptop", approver);
  await registerFakeDevice("not-the-approvers");
  const { provider, saved } = inMemoryOAuthProvider("approver-client");
  await assert.rejects(
    new Client({ name: "x", version: "1" }).connect(
      new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), { authProvider: provider }),
    ),
    UnauthorizedError,
  );
  const { html, redirect } = await approveInBrowser(saved.authorizationUrl!, approver);
  assert.match(html, /approver@example\.com/);
  await new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), { authProvider: provider }).finishAuth(
    redirect.searchParams.get("code")!,
  );

  const client = new Client({ name: "x", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), { authProvider: provider }));
  const result: any = await client.callTool({ name: "send_notification", arguments: { title: "Approver via OAuth" } });
  await client.close();
  assert.match(result.content[0].text, /Sent to 2 device/, "the approver's two devices, none of Nick's");
  assert.ok(received.some((p) => p.path === phone.path && p.payload.title === "Approver via OAuth"));

  const approverKeys = await (await admin("/admin/keys", {}, approver)).json();
  assert.ok(approverKeys.some((k: any) => k.name === "approver-client (oauth)"));
  assert.ok(!(await (await admin("/admin/keys")).json()).some((k: any) => k.name === "approver-client (oauth)"));
});

test(
  "on SIGTERM, running sends get their normal answer and the process exits by itself",
  { timeout: 30_000 },
  async () => {
    // Its own server, because the other tests need theirs to keep running.
    const { url, process: stopping } = await startServer();
    const device = await registerFakeDevice("shutdown-phone", "shutdown@example.com");
    const { key } = await createApiKey("shutdown", "shutdown@example.com");
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
    };

    // Two connections that would never end by themselves: an MCP stream and an idle keep-alive.
    const stream = await fetch(url + "/mcp", { headers: { ...headers, accept: "text/event-stream" } });
    assert.equal(stream.status, 200);
    const streamEnded = stream.text();
    const agent = new http.Agent({ keepAlive: true });
    const idleRequest = http.get(url + "/healthz", { agent });
    const [idleResponse] = await once(idleRequest, "response");
    const idleClosed = once(idleRequest.socket!, "close");
    idleResponse.resume();
    await once(idleResponse, "end");

    const held = Promise.withResolvers<void>();
    heldEndpoints.set(device.path, held.promise);
    const apiSend = fetch(url + "/api/notify", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Running (api)" }),
    });
    const mcpSend = fetch(url + "/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send_notification", arguments: { title: "Running (mcp)" } },
      }),
    });
    // Both are awaited below. If the test fails before that, the server is killed and they
    // reject, which must not bury the real failure under unhandled rejections.
    for (const send of [apiSend, mcpSend]) send.catch(() => {});
    while (received.filter((p) => p.path === device.path).length < 2) await sleep(10);

    const exited = once(stopping, "exit");
    stopping.kill("SIGTERM");
    await Promise.all([streamEnded, idleClosed]);
    // Not fetch: it can reuse the ended stream's connection, which a stopping server may still answer.
    const newConnection = net.connect(Number(new URL(url).port), "127.0.0.1");
    await assert.rejects(
      once(newConnection, "connect"),
      { code: "ECONNREFUSED" },
      "a stopping server takes no new connections",
    );
    assert.equal(stopping.exitCode, null, "it waits for the running sends");

    held.resolve();
    const releasedAt = Date.now();
    const apiResponse = await apiSend;
    assert.equal(apiResponse.status, 200);
    assert.deepEqual(await apiResponse.json(), { sent: 1, failed: 0 });
    const mcpResponse: any = await (await mcpSend).json();
    assert.equal(mcpResponse.result.content[0].text, "Sent to 1 device(s).");

    assert.deepEqual(await exited, [0, null], "exit code 0, not ended by the signal");
    assert.ok(Date.now() - releasedAt < 3_000, "nothing holds the exit open once the sends are answered");
    const history = await (await admin("/admin/notifications", {}, "shutdown@example.com")).json();
    assert.deepEqual(history.map((h: any) => h.title).sort(), ["Running (api)", "Running (mcp)"]);
  },
);
