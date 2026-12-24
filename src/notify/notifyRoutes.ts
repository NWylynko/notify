import { Hono } from "hono";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { verifyApiKey, type ApiKeyCaller } from "../apiKeys/apiKeys.ts";
import { pushToOwnerDevices } from "../devices/devices.ts";
import { mcpResourceMetadataUrl } from "../oauth/oauth.ts";
import { stoppingSignal } from "../shutdown.ts";

const pushMessageShape = {
  title: z.string().min(1).describe("Short headline shown in bold"),
  body: z.string().optional().describe("Detail text under the title"),
  url: z.url().optional().describe("Opened when the notification is tapped"),
};
const pushMessageSchema = z.object(pushMessageShape);

function buildNotifyMcpServer(caller: ApiKeyCaller) {
  const server = new McpServer({ name: "notify", version: "1.0.0" });
  server.registerTool(
    "send_notification",
    {
      description: "Send a push notification to the API key owner's phone (and every other device they registered).",
      inputSchema: pushMessageShape,
    },
    async (message) => {
      const { sent, failed } = await pushToOwnerDevices(caller.owner, message, `${caller.name} (mcp)`);
      console.log("mcp send_notification", JSON.stringify({ ...caller, sent, failed }));
      return {
        isError: sent === 0,
        content: [{ type: "text", text: `Sent to ${sent} device(s)${failed ? `, ${failed} failed` : ""}.` }],
      };
    },
  );
  return server;
}

export const notifyRoutes = new Hono()
  .post("/api/notify", async (c) => {
    const caller = await verifyApiKey(c.req.header("authorization"));
    if (!caller) return c.json({ error: "invalid API key" }, 401);
    const parsed = pushMessageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);
    // The key decides whose devices are notified: same URL for everyone.
    const result = await pushToOwnerDevices(caller.owner, parsed.data, `${caller.name} (api)`);
    console.log("api notify", JSON.stringify({ caller, ...result }));
    return c.json(result);
  })
  // Stateless MCP over Streamable HTTP: a fresh server + transport per request.
  .all("/mcp", async (c) => {
    const caller = await verifyApiKey(c.req.header("authorization"));
    // The header tells OAuth-capable MCP clients where to start signing in.
    if (!caller)
      return c.json({ error: "invalid API key" }, 401, {
        "WWW-Authenticate": `Bearer resource_metadata="${mcpResourceMetadataUrl}"`,
      });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await buildNotifyMcpServer(caller).connect(transport);
    const response = await transport.handleRequest(c.req.raw);
    // A GET opens an event stream that never ends by itself, which would hold up the shutdown.
    if (c.req.method === "GET") {
      const endStream = () => void transport.close();
      if (stoppingSignal.aborted) endStream();
      else stoppingSignal.addEventListener("abort", endStream, { signal: c.req.raw.signal });
    }
    return response;
  });
