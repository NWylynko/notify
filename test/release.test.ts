/**
 * What a release does before anything is tested: the first job of release.yml,
 * run here as the real script on a real Git repository. It decides whether there
 * is something to release, and writes the notes that whoever deploys it reads.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-release-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  return {
    dir,
    commit(subject: string, file = "src/server.ts") {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.appendFileSync(path.join(dir, file), subject + "\n");
      git("add", "-A");
      git("commit", "-qm", subject);
      return git("rev-parse", "HEAD");
    },
    /** A release is a tag, made by the last step of release.yml. */
    release: (name: string) => git("tag", name),
    pick(now: string, options: { event?: string; ref?: string; planned?: boolean; reason?: string } = {}) {
      const output = path.join(dir, ".git/output");
      const summary = path.join(dir, ".git/summary");
      for (const file of [output, summary]) fs.writeFileSync(file, "");
      const { status, stdout, stderr } = spawnSync("bash", [path.join(root, "scripts/pickRelease.sh"), now], {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: options.event ?? "schedule",
          GITHUB_REF: options.ref ?? "refs/heads/main",
          GITHUB_REPOSITORY: "NWylynko/notify",
          GITHUB_SHA: git("rev-parse", "HEAD"),
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          PLANNED_WINDOW: options.event === "workflow_dispatch" ? String(options.planned ?? false) : "",
          REASON: options.reason ?? "",
        } as unknown as NodeJS.ProcessEnv,
      });
      const written = fs.readFileSync(output, "utf8");
      return {
        status,
        said: stdout + stderr,
        name: /^name=(.*)$/m.exec(written)?.[1],
        previous: /^previous=(.*)$/m.exec(written)?.[1],
        notes: /^notes<<(.+)\n([^]*)\n\1$/m.exec(written)?.[2] ?? "",
      };
    },
  };
}

test("a release lists the commit, tickets, commits, and the settings and Kubernetes files that changed", (t) => {
  const repo = project();
  t.after(() => fs.rmSync(repo.dir, { recursive: true }));
  repo.commit("Start (HEY-1)", ".env.schema");
  const first = repo.pick("2026-12-27-0417");
  assert.equal(first.status, 0, first.said);
  assert.equal(first.name, "release-2026-12-27-0417");
  assert.match(first.notes, /\*\*Follows:\*\* nothing/);

  const live = repo.commit("Ring louder (HEY-2)");
  repo.release("release-2026-12-27-0417");
  repo.commit("Two more replicas (HEY-12)", "k8s/notify.yaml");
  repo.commit("Ring softer (HEY-3) (#9)");
  const head = repo.commit("Make the volume a setting (HEY-3)", ".env.schema");

  const { name, previous, notes } = repo.pick("2026-12-27-1016");
  assert.equal(name, "release-2026-12-27-1016");
  assert.equal(previous, "release-2026-12-27-0417");
  assert.ok(notes.includes(`**Commit:** \`${head}\``), notes);
  assert.ok(notes.includes(`compare/${live}...${head}`), notes);
  assert.ok(notes.includes("### Tickets\nHEY-3, HEY-12\n"), notes);
  assert.ok(notes.includes("- Ring softer (HEY-3) (#9)\n"), notes);
  assert.ok(!notes.includes("Ring louder"), notes);
  assert.ok(
    notes.endsWith("### Settings, database and Kubernetes files\n- M `.env.schema`\n- A `k8s/notify.yaml`"),
    notes,
  );
  assert.doesNotMatch(notes, /Urgent/);

  repo.release(name!);
  repo.commit("Fix a typo");
  const { notes: small } = repo.pick("2026-12-27-1616");
  assert.ok(small.includes("### Tickets\nNone\n") && small.endsWith("Kubernetes files\nNone changed"), small);
});

test("a window without changes, or with a release already, releases nothing; an urgent run still does", (t) => {
  const repo = project();
  t.after(() => fs.rmSync(repo.dir, { recursive: true }));
  repo.commit("One");
  repo.release("release-2026-12-27-2216");
  const nothing = (now: string, options?: Parameters<typeof repo.pick>[1]) => {
    const { status, name, said } = repo.pick(now, options);
    assert.deepEqual([status, name], [0, undefined], said);
    assert.match(said, /Nothing to release/);
  };
  const planned = { event: "workflow_dispatch", planned: true };
  const urgent = { event: "workflow_dispatch", reason: "Sends fail since 22:00" };
  nothing("2026-12-28-0415");
  nothing("2026-12-28-0415", planned);
  nothing("2026-12-28-0415", urgent);

  repo.commit("Two");
  // GitHub's late start of the 22:15 window, after midnight, when that window's release is out.
  nothing("2026-12-28-0414");
  nothing("2026-12-28-0414", planned);
  assert.equal(repo.pick("2026-12-28-0415").name, "release-2026-12-28-0415");
  assert.equal(repo.pick("2026-12-28-0415", planned).name, "release-2026-12-28-0415");
  const now = repo.pick("2026-12-28-0100", urgent);
  assert.equal(now.name, "release-2026-12-28-0100");
  assert.match(now.notes, /^\*\*Urgent:\*\* Sends fail since 22:00$/m);
});

test("only main is released, and a run by hand is either a planned window or urgent with a reason", (t) => {
  const repo = project();
  t.after(() => fs.rmSync(repo.dir, { recursive: true }));
  repo.commit("One");
  for (const options of [
    { ref: "refs/heads/agent/x" },
    { event: "workflow_dispatch" },
    { event: "workflow_dispatch", reason: "  " },
    { event: "workflow_dispatch", planned: true, reason: "both" },
  ]) {
    const { status, name, said } = repo.pick("2026-12-27-0415", options);
    assert.deepEqual([status, name], [1, undefined], said);
    assert.match(said, /Nothing released/);
  }
});

test("the script has the schedule's times, and only a release moves latest, after the tests and one start", () => {
  const [, minute, hours] = /cron: "(\d+) ([\d,]+) \* \* \*"/.exec(read(".github/workflows/release.yml"))!;
  const times = hours.split(",").map((hour) => hour.padStart(2, "0") + minute);
  assert.ok(read("scripts/pickRelease.sh").includes(`for start in ${times.join(" ")}; do`), times.join(" "));

  assert.doesNotMatch(read(".github/workflows/publish.yml"), /:latest|:release-/);
  const release = read(".github/workflows/release.yml");
  assert.match(
    release,
    /^  tests:\n    needs: pick\n(?:    #.*\n)*    if: github\.ref == 'refs\/heads\/main' && needs\.pick\.outputs\.name != ''\n/m,
  );
  assert.match(release, /^    uses: \.\/\.github\/workflows\/publish\.yml$/m);
  assert.match(release, /^  image-starts:\n    needs: tests\n/m);
  assert.match(release, /^  release:\n    needs: \[pick, tests, image-starts\]\n/m);
  assert.doesNotMatch(release, /always\(\)|continue-on-error|!cancelled/);
});
