import { spawn, execFileSync } from "node:child_process";

/**
 * A throwaway Postgres in Docker, on a random host port. The official image
 * logs "ready to accept connections" twice: once for the init-time server and
 * once for the real one, so wait for the second.
 */
export async function startTestDatabase(stopFns: Array<() => void>) {
  // When the Docker daemon lives on another host (e.g. a sidecar pod), publish on
  // all interfaces and connect via that host instead of loopback.
  const dockerHost = process.env.TESTCONTAINERS_HOST_OVERRIDE;
  const name = `notify-test-${process.pid}`;
  execFileSync("docker", [
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-e",
    "POSTGRES_PASSWORD=test",
    "-e",
    "POSTGRES_DB=notify",
    "-p",
    dockerHost ? "5432" : "127.0.0.1::5432",
    "postgres:18-alpine",
  ]);
  stopFns.push(() => {
    execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  });

  await new Promise<void>((resolve, reject) => {
    const logs = spawn("docker", ["logs", "-f", name]);
    let seen = 0;
    const onData = (d: Buffer) => {
      seen += d.toString().split("ready to accept connections").length - 1;
      if (seen >= 2) {
        logs.kill();
        resolve();
      }
    };
    logs.stdout.on("data", onData);
    logs.stderr.on("data", onData);
    logs.on("exit", () => seen < 2 && reject(new Error("postgres container exited before ready")));
  });

  const port = execFileSync("docker", ["port", name, "5432"]).toString().trim().split("\n")[0].split(":").pop();
  return `postgres://postgres:test@${dockerHost ?? "127.0.0.1"}:${port}/notify`;
}
