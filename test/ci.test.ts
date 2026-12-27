/**
 * `pnpm run ci` may leave out tests that Déjà vu knows have passed on the same
 * commit, but only in a workspace and on a pull request. Everything else, such
 * as main or a release, runs every test, whatever was recorded.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const SUITE = "node --test test/*.test.ts";

/** Runs the real script, with stand-ins that write down how they were started. */
function runCi(event: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-ci-"));
  const log = path.join(dir, "log");
  for (const name of ["bin/corepack", "bin/node", "scripts/dejavu"]) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${path.basename(name)} $*" >> "${log}"\n`, {
      mode: 0o755,
    });
  }
  const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, BASH_ENV, ...env } = process.env;
  const { status, stderr } = spawnSync("bash", [path.join(root, "scripts/ci.sh")], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...env,
      PATH: `${dir}/bin:${env.PATH}`,
      ...(event && { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event }),
    },
  });
  assert.equal(status, 0, stderr);
  const started = fs.readFileSync(log, "utf8").trim().split("\n");
  fs.rmSync(dir, { recursive: true });
  return started;
}

test("only a workspace and a pull request may leave out tests that passed; everything else runs them all", () => {
  const before = ["corepack pnpm install --frozen-lockfile", "node --run typecheck"];
  for (const event of ["", "pull_request"]) {
    assert.deepEqual(runCi(event), [...before, `dejavu run --suite test -- ${SUITE}`], event);
  }
  for (const event of ["push", "schedule", "workflow_dispatch", "pull_request_target"]) {
    assert.deepEqual(runCi(event), [...before, "node --run test"], event);
  }
});

test("Déjà vu knows the same suite as `pnpm test`, and CI's Node", () => {
  const { command, language } = JSON.parse(read("dejavu.json")).suites.test;
  assert.equal(command.join(" "), SUITE);
  assert.equal(JSON.parse(read("package.json")).scripts.test, SUITE);
  // Elsewhere nothing is recorded, so another Node does no harm there.
  if (process.env.DEV_IMAGE === read(".dev-image").trim()) assert.equal(language, `node@${process.versions.node}`);
});

test("only the test job, a release that calls it, and the report of a deleted branch have Déjà vu's login", () => {
  const dir = path.join(root, ".github/workflows");
  const jobsWithLogin = fs.readdirSync(dir).flatMap((file) => {
    const workflow = read(`.github/workflows/${file}`);
    assert.doesNotMatch(workflow, /^ *pull_request_target:|write-all/m, file);
    const [head, jobs] = workflow.split(/^jobs:\n/m);
    assert.doesNotMatch(head, /id-token/, file);
    return jobs
      .split(/^(?=  [\w-]+:\n)/m)
      .filter((job) => /^ +id-token: write/m.test(job))
      .map((job) => `${file} ${job.trim().split(":")[0]}`);
  });
  assert.deepEqual(jobsWithLogin.sort(), ["deleted-branches.yml report", "publish.yml test", "release.yml tests"]);
});
