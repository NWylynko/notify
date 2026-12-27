# notify

Self-hosted push notifications to my phone. A tiny web app you add to the iPhone
Home Screen and tap "Set up notifications" in; an HTTP API and an MCP server let
other systems send to every registered device. Replaces Push by Techulus.

Live at **https://notify.wylynko.dev** (behind Cloudflare Access).

Public access is the shared Cloudflare Tunnel `Homelab`, not a Notify tunnel.
Do not create a Notify-specific tunnel, connector, or token Secret. The tunnel
route is `notify.wylynko.dev` → `http://notify.notify.svc.cluster.local:3000`
(Service `notify`, namespace `notify`, port `3000`).

## Deploy

Merging to `main` only builds and publishes `ghcr.io/nwylynko/notify:sha-<commit>`.
At most every six hours, `main` is tested in full and
[released](https://github.com/NWylynko/notify/releases), which also moves `:latest`.
To go live, open a PR in NWylynko/homelab that bumps the commit and image digest to
the release's in
[`notify/kustomization.yaml`](https://github.com/NWylynko/homelab/blob/main/notify/kustomization.yaml);
homelab's `deploy` workflow applies it on merge. Live = the pinned commit.
`k8s/notify.yaml` is the base that overlay pins; it is not applied directly.

## Send a notification

```sh
curl -X POST https://notify.wylynko.dev/api/notify \
  -H "Authorization: Bearer $NOTIFY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title":"Deploy finished","body":"main is live","url":"https://example.com"}'
# {"sent":1,"failed":0}
```

`title` is required; `body` and `url` (opened on tap) are optional.

**MCP:** Streamable HTTP at `https://notify.wylynko.dev/mcp`, header
`Authorization: Bearer <key>`, one tool: `send_notification { title, body?, url? }`.

```sh
claude mcp add --transport http notify https://notify.wylynko.dev/mcp \
  --header "Authorization: Bearer $NOTIFY_API_KEY"
```

Clients that only speak OAuth (`adm mcp add notify https://notify.wylynko.dev/mcp`,
claude.ai custom connectors) sign in through the browser: pass Cloudflare Access,
approve, and the client gets its own API key (listed as `<client> (oauth)`).

API keys are created and revoked in the web app. Everyone who signs in through
Cloudflare Access has their own devices, keys and history, and a key only
notifies its owner's devices. To add someone, add their email to the Access policy.

## Develop

```sh
pnpm install
pnpm test        # end-to-end: real server, Docker Postgres, fake Access + push service
pnpm dev         # local server on :3000 with a fake Access; prints a JWT for the admin UI
pnpm typecheck
pnpm run ci      # both checks, exactly as CI runs them
```

Node 24 runs the TypeScript directly; there is no build step.
