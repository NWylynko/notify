import { createRemoteJWKSet, jwtVerify } from "jose";
import { createMiddleware } from "hono/factory";
import { ENV } from "varlock/env";

const teamDomain = ENV.CF_ACCESS_TEAM_DOMAIN.replace(/\/$/, "");
const accessKeys = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));

/**
 * Cloudflare Access sits in front of the tunnel and signs every request it lets
 * through. Verifying that signature here means nothing that reaches the pod
 * another way (inside the cluster, a misrouted tunnel, a bypassed path) can
 * manage keys or devices.
 */
export const requireCloudflareAccess = createMiddleware<{ Variables: { accessEmail: string } }>(async (c, next) => {
  const token = c.req.header("cf-access-jwt-assertion");
  if (!token) return c.json({ error: "missing Cloudflare Access token" }, 401);
  try {
    const { payload } = await jwtVerify(token, accessKeys, { issuer: teamDomain, audience: ENV.CF_ACCESS_AUD });
    c.set("accessEmail", String(payload.email ?? payload.sub));
  } catch (error) {
    console.warn("requireCloudflareAccess rejected", String(error));
    return c.json({ error: "invalid Cloudflare Access token" }, 401);
  }
  await next();
});
