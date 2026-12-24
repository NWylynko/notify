import type { ServerType } from "@hono/node-server";
import { sql } from "./database.ts";

const stopping = new AbortController();

/** Aborts when the server starts to shut down. Responses that never end by themselves must end on it. */
export const stoppingSignal = stopping.signal;

/**
 * With the preStop sleep in k8s/notify.yaml (10 s) this must fit in that file's
 * terminationGracePeriodSeconds (30 s), or the pod is killed before it is done.
 */
const SHUTDOWN_DEADLINE_MS = 15_000;

/**
 * On SIGTERM: take no new connections, finish the running requests, close the
 * database pool, exit 0. It needs a handler because the server is process 1 in
 * its container, and Linux ignores SIGTERM for process 1 without one.
 */
export function exitCleanlyOnSigterm(server: ServerType) {
  process.once("SIGTERM", () => {
    console.log("SIGTERM: finishing running requests");
    setTimeout(() => {
      console.error(`shutdown took over ${SHUTDOWN_DEADLINE_MS} ms, cutting off what is still running`);
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    server.close(async () => {
      // Last, because running sends still write to it.
      await sql.end();
      console.log("shutdown complete");
      process.exit(0);
    });
    stopping.abort();
    // close() only drops the connections that are idle right now. A kept-alive one
    // that becomes idle later, like that of an ended MCP stream, would hold it up.
    if ("closeIdleConnections" in server) setInterval(() => server.closeIdleConnections(), 100);
  });
}
