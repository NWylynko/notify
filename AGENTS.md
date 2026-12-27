# AGENTS.md

Keep this file up to date.

Self-hosted Web Push for Nick's devices (and anyone else he lets through
Cloudflare Access). Replaced Push by Techulus (2026-11-15).

## Shape

```
src/server.ts                       entry: Hono app, route wiring, schema bootstrap
src/database.ts                     postgres client + idempotent schema (advisory-locked)
src/apiKeys/apiKeys.ts              create/verify/revoke API keys (sha256-hashed) + admin routes
src/devices/devices.ts              push subscriptions + pushToAllDevices (web-push, VAPID)
src/access/requireCloudflareAccess.ts   verifies Cf-Access-Jwt-Assertion on /admin/*
src/notify/notifyRoutes.ts          POST /api/notify and /mcp (stateless Streamable HTTP)
src/oauth/oauth.ts                  MCP OAuth: discovery docs, dynamic registration, Access-gated approve page, PKCE token → API key
src/history/notificationHistory.ts  every send recorded (source = "<key> (api|mcp)" | "test button") + /admin/notifications (latest 100)
src/shutdown.ts                     SIGTERM: finish running requests, close the DB pool, exit 0
public/                             the installable web app: index.html, app.js, sw.js, manifest
test/notify.e2e.test.ts             the test suite — boots the real server
test/devImage.test.ts               CI's test jobs run in the image `.dev-image` names
test/ci.test.ts                     only a workspace and a PR may leave out tests that passed before
.dev-image                          the image agents and CI's tests run in; see "The dev image"
scripts/ci.sh                       `pnpm run ci`: install, type check, tests through Déjà vu
scripts/dejavu, dejavu.json         Déjà vu's safety net (a copy, don't edit it) and our suite
test/release.test.ts                what a release picks and lists, on a real Git repository
scripts/pickRelease.sh              release.yml's first job: whether to release, and the notes
scripts/startImageOnce.sh           starts a built image once before it is released
scripts/devServer.ts                local dev with a fake Access team domain
.github/workflows/                  publish.yml (test, publish), release.yml, secret-scan.yml, workflow-guard.yml, deleted-branches.yml; see "CI rules"
k8s/notify.yaml                     base cluster manifests; the homelab overlay is what gets applied
```

No build step: Node 24 strips the TypeScript types at runtime. Only erasable
syntax is allowed (`erasableSyntaxOnly` in tsconfig) — no enums, no parameter
properties. `pnpm typecheck` is the only type check.

## Auth model

| Path | Guarded by |
|------|-----------|
| `/`, static files | Cloudflare Access at the edge |
| `/admin/*` | Access at the edge AND `requireCloudflareAccess` verifying the JWT (team JWKS + AUD) |
| `/api/notify`, `/mcp` | Access **Bypass** policy at the edge; our API keys in the app |
| `/.well-known/*`, `/oauth/register`, `/oauth/token` | Access **Bypass**; public by design (OAuth discovery, registration, PKCE exchange) |
| `/oauth/authorize` | Access at the edge AND `requireCloudflareAccess`; POST also requires `Origin` = `PUBLIC_URL` (CSRF) |
| `/healthz` | nothing in the app (cluster probes); behind Access from outside. Returns `{"status":"ok","version":"<7-char commit>"}` |

The Access Bypass app must cover `api`, `mcp`, `.well-known`, `oauth/register`
and `oauth/token`, otherwise machine callers get Access's HTML login page instead
of our JSON (adm shows that as "Unexpected token '<'"). `oauth/authorize` must
stay protected — it is the sign-in.

## Users

Multi-user since 2026-11-16. A user is a Cloudflare Access email (lowercased);
there is no user table or signup. Whoever the Access policy lets in gets their
own devices, API keys and history. `devices`, `api_keys`, `notifications` and
`oauth_codes` each carry an `owner` column and every admin query filters on it.

There is one `/api/notify` and one `/mcp` for everyone: the API key decides the
owner, and a send only reaches that owner's devices. OAuth-issued keys belong
to whoever approved the sign-in. A browser's push subscription is unique, so
registering it as a different user moves the device to them.

Rows from before multi-user were backfilled to `nick@wylynko.com`
(`LEGACY_OWNER` in `database.ts`); the backfill is idempotent and runs at boot.

## MCP OAuth

`adm mcp add` (and claude.ai connectors) only speak OAuth. `/mcp`'s 401 carries
`WWW-Authenticate: Bearer resource_metadata=…`; clients discover, register
(DCR, public clients, PKCE S256 only), send you to `/oauth/authorize`, and
exchange the code. The access token IS an API key named `<client> (oauth)`:
no expiry, no refresh grant, revoke it in the app. The authorization response
carries `iss` (RFC 9207) — adm's pi-mcp rejects a mismatch, so `PUBLIC_URL`
must equal the origin clients use. Verified against both the MCP SDK (tests)
and adm's pi-mcp library.

## iOS Web Push gotchas

- Push only exists in a Home Screen web app opened standalone. In a Safari tab
  `PushManager` is undefined; the page says so.
- `Notification.requestPermission()` must be the first await in the tap handler.
- Every push must show a notification (`userVisibleOnly`); `sw.js` never returns early.
- The manifest link is `crossorigin="use-credentials"` because it is behind Access.
- `VAPID_SUBJECT` must not be localhost — Apple rejects it with 403 BadJwtToken.
- A 404/410 from the push service deletes the device row; any other failure is logged.

## Caching

Every page asset is served `Cache-Control: no-cache`, and `/` loads
`/app.js?v=<sha256 prefix>`. Without that, Cloudflare's edge and browsers
heuristically cached the old app.js (static extension, no Cache-Control, only
Last-Modified) and a deploy's UI change silently didn't appear. Keep the
`src="/app.js"` tag literal — server.ts rewrites it and refuses to boot if it can't.

## Testing

`corepack pnpm run ci` installs, then runs `typecheck` and the tests. CI's `test` job runs
exactly that, on PRs and on `main`; if it fails, no image is published. Commit,
let it pass, then push that commit.

`pnpm test` needs Docker (it starts a throwaway `postgres:18-alpine`). The fake
push service is HTTPS with a self-signed cert passed via `NODE_EXTRA_CA_CERTS`
(web-push only speaks https), and decrypts payloads with `http_ece` — so the
encryption path is real. A Playwright-driven Chrome cannot create push
subscriptions ("Registration failed - permission denied"), so real-device
subscribe can only be verified on a phone.

### The dev image

Agents and CI's `test` job work in the same image, so a commit passes or fails
the same way for both. `.dev-image` names it on one line, with tag and digest. It
is ADM's public `adm-dev` image, which already has Node 24, corepack (for the pnpm
in `package.json`), openssl, the Docker CLI and `dejavu`. Build our own only when
we need a tool it lacks.

- **CI installs no tools.** Never add a setup step to a job that runs the tests.
- **Postgres starts in Docker next to the image**, not inside it. Its port is on
  the host `docker` (`TESTCONTAINERS_HOST_OVERRIDE`), in a workspace and in CI.
- **To update the image**, change the line in `.dev-image` and in `publish.yml` in
  one PR; `test/devImage.test.ts` fails if they differ. Take the `sha-<commit>` tag
  of an [ADM release](https://github.com/NWylynko/agentic-dev-machines/releases)
  and get its digest with `docker buildx imagetools inspect`.
- A workspace knows its own image as `DEV_IMAGE`. If that isn't the one in
  `.dev-image`, say so when a result differs from CI.

### Déjà vu

[Déjà vu](https://github.com/NWylynko/deja-vu) remembers which tests passed on a
commit, so a PR's `test` job leaves out those its agent already ran.

- **Commit, run `corepack pnpm run ci`, let it finish, then push that commit.**
- **Only a run in the `.dev-image` image, without uncommitted files and with
  `DEJAVU_TOKEN` set, is recorded.** Otherwise every test still runs. Only the line
  `dejavu: saved N results` means that something was recorded. Never print the
  token, and never set `DEV_IMAGE` yourself.
- **`main` and releases run every test**, without Déjà vu, whatever was recorded.
- **A PR is tested on its own commit**, not on its merge with `main`. The two first
  meet on `main`.
- **A recorded failure fails the PR at once.** Fix the code and commit. Only if the
  code isn't to blame, use "Re-run jobs".
- **Every test must pass without the others**, because those can be left out. Give
  a test that counts devices or sends a user of its own.
- **Change Node in `dejavu.json` together with `.dev-image`**; a test compares them.
- `deleted-branches.yml` reports deleted branches, so that their results go too.

## CI rules

The repo and its Actions logs are public, and anyone can open a PR, so treat
every PR as untrusted, including the ones agents write.

- **Pin every action to a full commit SHA**, with the version in a comment
  (`uses: owner/repo@<sha> # v1.2.3`). Dependabot opens a weekly PR to bump them.
- **Least privilege.** Workflows default to `contents: read`. `id-token: write` is
  only for Déjà vu, in `test` and in `deleted-branches.yml`. Only `publish`
  (`packages: write`) and release.yml's `release` (also `contents: write`) can
  write; both need `test` and run only on `main`, never on a PR or another branch.
  release.yml's `tests` has to grant what publish.yml's jobs ask for, or GitHub
  starts no release. Checkouts use
  `persist-credentials: false`. Never use `pull_request_target`, and never give a
  PR job a secret.
- **Workflow changes need the `workflows-reviewed` label.** The
  `workflows-reviewed` check fails a PR that touches `.github/workflows/**`
  without it, Dependabot's included. A maintainer reads the diff and applies it;
  agents never label their own PR. Labelling starts the check again. Don't
  re-run the old failed run: it still sees the old labels. The label survives
  later pushes, so remove it if the workflows change again.
- **No secrets in history.** The `gitleaks` check scans the full history on every
  PR and every push to `main`. Its output must stay redacted.

`test`, `gitleaks` and `workflows-reviewed` are the check names to require on
`main`. Don't rename those jobs.

A PR runs its own copy of the workflows, so it could weaken these checks. The
person applying the label is the real gate; also look closely at any change to
`.gitleaksignore` or a `.gitleaks.toml`.

If `gitleaks` fails:

- **It could be real:** treat it as leaked. Tell Nick, who rotates it; deleting
  it in a later commit doesn't help. Never paste the value into a PR, ticket or log.
- **It is a confirmed fake:** use an obviously fake value that doesn't match. If
  it is already on `main`, add its exact fingerprint to `.gitleaksignore` with a
  reason. Inline `gitleaks:allow` comments are ignored on purpose.

Run it before pushing, with the version pinned in `secret-scan.yml`:

```bash
gitleaks git --redact --verbose --ignore-gitleaks-allow \
  --log-opts="--full-history --remerge-diff HEAD" .
```

## Config and secrets

`.env.schema` is the schema (varlock; `pnpm codegen` regenerates `env.d.ts`,
which is committed because auto-generation is off — the container's filesystem
is read-only). Values live in Infisical (`prod` env) and reach the cluster via
`scripts/syncSecretsToCluster.sh` → Secret `notify-secrets`.

Rotating the VAPID keys invalidates every device; they must re-subscribe.

## Stopping

A stopping pod first sleeps 10 s (`preStop` in `k8s/notify.yaml`) while it still
takes sends, because Kubernetes needs a moment to route traffic away. Then it gets
SIGTERM, and `src/shutdown.ts` refuses new connections, finishes the running
requests, closes the database pool and exits 0. It gives up after 15 s and exits 1.
The sleep and that deadline must fit in `terminationGracePeriodSeconds` (30 s). A
response that never ends by itself, like the `/mcp` GET stream, must end on
`stoppingSignal`, or every shutdown runs into the deadline.

## Database

Its own Neon project (endpoint `ep-damp-butterfly-bd1655ry`, pooler), database
`notify`. The URL lives only in Infisical `prod`. Tests and dev use Docker
Postgres, never Neon.

## Deploy

Merging to `main` does not deploy, and does not release. GitHub Actions runs the
tests, then publishes `ghcr.io/nwylynko/notify:sha-<commit>` and nothing else.

### Releases

`release.yml` releases `main`'s newest commit, at most once in each window: 04:15,
10:15, 16:15 and 22:15 UTC. It runs every test, builds the image and starts it
once. Only then does that digest get the tags `release-<date>-<time>` and
`:latest`, and a GitHub release that lists the commit, digest, tickets and changed
settings, database and `k8s/` files. Nothing new, or a red test, releases nothing.

- **notify-dev starts each window**, because GitHub's schedule is often hours late
  and only the fallback. A second start in the same window releases nothing.
  `gh workflow run release.yml --ref main -f planned-window=true`
- **Urgent only**, for something that can't wait for the next window. It runs the
  same tests: `gh workflow run release.yml --ref main -f reason="..."`
- **Every run on `main` is a real release.** Never start one to try a change. On
  another branch, the first job refuses.
- To change the times, change release.yml and `scripts/pickRelease.sh` together.

### Going live

The cluster runs what NWylynko/homelab pins in
[`notify/kustomization.yaml`](https://github.com/NWylynko/homelab/blob/main/notify/kustomization.yaml):
this repo's `k8s/notify.yaml` at a commit, and the image by digest. To go live:

1. Take the commit and digest from the
   [newest release](https://github.com/NWylynko/notify/releases/latest).
2. Open a PR in NWylynko/homelab that bumps both the commit and the digest in
   `notify/kustomization.yaml`. Its `deploy` workflow shows the diff on the PR
   and applies it on merge.

To check what is running, `GET /healthz`: `version` is the first 7 characters of
the commit the image was built from. `publish.yml` passes it as the `GIT_SHA`
build arg and the `Dockerfile` makes it an env var; runs without it (local, dev)
report `"dev"`. The probes only look at the 200.

Live = the pinned commit, not the tip of `main` here or `:latest`. Changes to
`k8s/notify.yaml` go live the same way. Don't change the cluster by hand:
anything that differs from the pin is drift, which homelab's `check.sh` reports.

Cluster: homelab K3s, namespace `notify`, 2 app replicas. Public access is the
shared remotely-managed Cloudflare Tunnel `Homelab`. Do not create a
Notify-specific tunnel, connector, or token Secret, and do not run cloudflared
in this namespace. Ingress on that tunnel:

`notify.wylynko.dev` → `http://notify.notify.svc.cluster.local:3000`

That origin is Service `notify` in namespace `notify`, port `3000` (named `http`).
