/**
 * Agents and CI work in the same image, so a commit passes or fails the same
 * way for both. `.dev-image` names it for agents; a workflow can't read that
 * file, so it repeats the line, and this keeps the two equal.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const root = new URL("../", import.meta.url);
const workflowsDir = new URL(".github/workflows/", root);

test("every job that runs our tests does so in the image .dev-image names", () => {
  const devImageFile = fs.readFileSync(new URL(".dev-image", root), "utf8");
  assert.match(
    devImageFile,
    /^ghcr\.io\/nwylynko\/agentic-dev-machines\/adm-dev:sha-[0-9a-f]{12}@sha256:[0-9a-f]{64}\n$/,
  );
  const devImage = devImageFile.trim();

  const testJobs: string[] = [];
  for (const file of fs.readdirSync(workflowsDir)) {
    const jobs = fs.readFileSync(new URL(file, workflowsDir), "utf8").split(/^jobs:\n/m)[1];
    for (const job of jobs.split(/^(?=  [\w-]+:\n)/m)) {
      const where = `${file} ${job.trim().split(":")[0]}`;
      for (const [image] of job.matchAll(/\S*\/adm-dev\S*/g)) assert.equal(image, devImage, where);
      if (!/pnpm (run )?(ci|test|typecheck)\b/.test(job)) continue;

      testJobs.push(where);
      // Without DEV_IMAGE, Déjà vu records nothing while the job stays green.
      assert.ok(
        job.includes(
          `    container:\n      image: &dev-image ${devImage}\n      env:\n        DEV_IMAGE: *dev-image\n`,
        ),
        `${where} must run in .dev-image and set DEV_IMAGE to it`,
      );
      assert.doesNotMatch(job, /setup-node|action-setup/, `${where} must not install its own tools`);
    }
  }
  assert.ok(testJobs.includes("publish.yml test"), `jobs that run the tests: ${testJobs}`);
});
