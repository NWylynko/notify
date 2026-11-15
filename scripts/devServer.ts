/**
 * Local dev without Cloudflare: a throwaway Postgres, a fake Access team domain,
 * and the real server. Prints an Access JWT to send as Cf-Access-Jwt-Assertion
 * (e.g. Playwright `page.setExtraHTTPHeaders`). Ctrl-C tears everything down.
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { generateVAPIDKeys } from "web-push";
import { startTestDatabase } from "../test/testDatabase.ts";

const stopFns: Array<() => void> = [];
const databaseUrl = await startTestDatabase(stopFns);

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "dev", alg: "RS256" };
const access = http.createServer((_, res) => res.end(JSON.stringify({ keys: [jwk] }))).listen(0, "127.0.0.1");
await once(access, "listening");
const teamDomain = `http://127.0.0.1:${(access.address() as any).port}`;
const token = await new SignJWT({ email: "dev@localhost" })
  .setProtectedHeader({ alg: "RS256", kid: "dev" })
  .setIssuer(teamDomain)
  .setAudience("dev")
  .setIssuedAt()
  .setExpirationTime("12h")
  .sign(privateKey);

const vapid = generateVAPIDKeys();
const server = spawn(process.execPath, ["src/server.ts"], {
  stdio: "inherit",
  env: {
    ...process.env,
    PORT: process.env.PORT ?? "3000",
    DATABASE_URL: databaseUrl,
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_AUD: "dev",
  },
});
console.log(`\nCf-Access-Jwt-Assertion: ${token}\n`);

const shutdown = () => {
  server.kill();
  access.close();
  stopFns.forEach((f) => f());
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
server.on("exit", shutdown);
