# AEEIS single-host production stack

Run one independent stack on `aeeis-sg` (SG) and one on `kk-cn` (CN).
**For existing installations, follow the [production migration runbook](../../docs/runbooks/aeeis-production-migration.md)
before starting this stack.** It covers draining workflows, preserving tokens,
backing up both Postgres clusters and application data, restoring into fresh volumes,
verification with a real model and schema-aware rollback.

## Pre-deploy test gate

From the repository root with dependencies installed, run `npm run test:deploy`
instead of `npx vitest run`. It runs the full suite in two phases, with the
Temporal workflow file alone after the other tests, and reports both results.
Set `AEEIS_TEST_MAX_WORKERS` to override the default available CPUs minus one
(minimum one), and `AEEIS_TEST_TEMPORAL_SETUP_TIMEOUT_MS` to override the
300000ms setup/teardown timeout. Set `AEEIS_TEST_TEMPORAL_DOWNLOAD_DIR` to a
persistent cache directory mounted into fresh test containers to reuse the test-server binary.

## Production configuration

`compose.yml` fixes `AEEIS_ENV=production`, `AEEIS_TEMPORAL_USE_VERSIONING=1`,
`AEEIS_DEMO_MODE=0`, and defaults `AEEIS_TRUSTED_INTERNAL_HOSTS=api,worker`.
There are no fixture services or fixture model defaults in the production file.

Choose the regional placeholder template and keep the selected file private:

```bash
cd deploy/stack
cp stack.env.example.sg stack.env   # kk-cn: stack.env.example.cn
chmod 600 stack.env
# Edit locally: replace every REPLACE_WITH_* value, preserving existing tokens.
./bin/deploy.sh --env-file ./stack.env
# Or deploy a prebuilt, reviewed release:
AEEIS_DEPLOY_IMAGE=registry/aeeis:REPLACE_WITH_COMMIT ./bin/deploy.sh --env-file ./stack.env --no-build
```

`bin/deploy.sh` refuses to run without `--env-file`. Compose requires
`STACK_ENV_FILE` and the deployment settings with `${VAR:?}` guards; there is
no implicit `stack.env` fallback. For direct Compose commands, the selected file
must set `STACK_ENV_FILE` to its own path relative to `compose.yml` (templates
use `./stack.env`) or an absolute path. Supply the recorded image/build file too:

```bash
set -a; . ./stack.env; set +a
export AEEIS_STACK="${AEEIS_STACK:-aeeis-cn-prod}"
docker compose -p "$AEEIS_STACK" -f compose.yml --env-file stack.env --env-file ".current.$AEEIS_STACK.env" config --quiet
./bin/stack.sh start  # guard + preload all images + up --pull never
```

The default project is `aeeis-cn-prod`; `AEEIS_STACK` overrides it. Every helper
passes an explicit `-p`. Set `AEEIS_LEGACY_STACK` to the inventoried old project
(default `aeeis-cn`). Startup refuses that project name, volumes labeled for a
different Compose project, and target volumes/container names/writable bind mounts
referenced by legacy containers, even stopped ones. Restore into fresh volumes.
Defaults are `<project>-postgres`, `<project>-temporal-postgres`, and
`<project>-data`. The existing CN queue is `aeeis-agent`; queue and project names
are independent. Preserve the inventoried queue during migration.

The env file is also sourced by bash helpers, so single-quote JSON and values
with spaces. Runtime secrets support `*_FILE`, but direct and file variants
cannot coexist, even with an empty direct value. `STACK_ENV_FILE` deliberately
avoids the runtime's `AEEIS_*_FILE` secret convention.

`AEEIS_GIT_COMMIT` identifies the release in Run debug bundles. `bin/deploy.sh`
passes the checkout's full SHA as a Docker build argument; the image stores it
in both `ENV AEEIS_GIT_COMMIT` and the OCI `org.opencontainers.image.revision`
label. For `--no-build`, the helper reads that label after pulling the image,
then falls back to a hex commit image tag (never the local checkout's SHA).
An explicit shell/systemd value takes precedence over the selected env file;
both override derived metadata. Use a 7–40 character git SHA. Untagged legacy
images without metadata retain their image environment; helpers omit the
override instead of exporting `unknown`. Systemd startup also resolves image
labels after pulling, so an image absent at startup can supply its SHA.

The resolved SHA is recorded in `.candidate.<stack>.env`, `.current.<stack>.env`
and `.previous.<stack>.env`, so promotion, rollback and systemd restarts retain
the release identity. Helpers include `compose.commit.yml` for both API and
worker only when a SHA is available. For direct Compose commands, include
`-f compose.yml -f compose.commit.yml` and supply `AEEIS_GIT_COMMIT` in the
selected `--env-file`, recorded release file, or shell environment. Omit that
override file to retain the image's metadata; helpers resolve older release
files too.
The older `deploy/production/compose.yml` passes the build argument and leaves
runtime precedence to the image and `.env.production` (no empty environment
override); build it with `--env-file .env.production` when the SHA is there.

Configure a **real provider** through `AEEIS_MODEL_BASE_URL` (HTTPS
OpenAI-compatible base), `AEEIS_MODEL` (actual model or ARK endpoint ID), and
`AEEIS_MODEL_API_KEY`. SG can use an approved overseas provider; CN can use ARK
or another approved mainland provider. Examples contain placeholders only;
obtain the endpoint/model/key from the approved provider account. For a file
key, remove `AEEIS_MODEL_API_KEY` and use
`AEEIS_MODEL_API_KEY_FILE=/run/aeeis-secrets/model-key`; install
`secrets/model-key` owned by UID 1000, mode 0400. Only configure
`AEEIS_MODEL_HEALTH_URL` if the provider exposes an appropriate real endpoint.
Do not enable insecure-HTTP flags in production.

The API reads `secrets/` only when it starts. After changing a file there
(`local-tools.json`, a key, `ssh/`), run `bin/deploy.sh` again, even without a
new commit: it fingerprints the directory (names, sizes, modes, owners and
modification times, never contents) into the API's
`aeeis.secrets-fingerprint` label, so a change restarts the API, and it prints
the fingerprint. Run it as root so it can see the whole directory.

Keep the **existing access and worker tokens** during migration so Toolkit
Global and other callers continue to work. Preserve the old Temporal namespace,
queue and database credentials when carrying over state. A fresh installation
can generate secrets locally with `openssl rand -hex 32`. Never commit live env
files or secrets. The regional templates contain no actual IPs, domains or keys.

### Bot computer (optional)

A Bot can get its own computer: a container on a separate Docker host, reached
over SSH, with Claude Code as the coding executor and an independent acceptance
check. The engine runs in the API container, so only the API needs it. Without
`AEEIS_LOCAL_TOOLS_CONFIG` the stack runs as before.

1. On the Docker host, build the sandbox image once: `docker build -t
   aeeis-sandbox:3 sandbox/` (from this repository).
2. Copy `local-tools.example.instabox.json` to `secrets/local-tools.json` and
   replace `REPLACE_WITH_MACHINE_NAME`. For a host other than Instabox, set
   `ssh` to a host the API container can reach and drop `sshLoginCommand` and
   `previewCommand` (without `previewCommand`, set `previewPorts` to `[]`).
3. Put the Instabox API key in `secrets/instabox-key` and a dedicated Anthropic
   key with a spending limit in `secrets/executor-key` (uid 1000, mode 0400).
4. Uncomment `AEEIS_LOCAL_TOOLS_CONFIG` and `AEEIS_EXECUTOR_API_KEY_FILE` in
   the env file and redeploy.

On first use the API has no SSH host entry, so it runs `sshLoginCommand`
(`/app/scripts/instabox-login.sh`). That creates an SSH key and a short-lived
certificate in the `<stack>-home-config` volume, writes the
`instabox-<machine>` host entry, and the API connects. A refused login renews the
certificate; a paused or cooling-down machine is waited for up to
`sshWaitSeconds`. The API container needs outbound access to the SSH gateway
and to the npm registry for the pinned `instabox` CLI. The Anthropic key never
enters the Bot's container: the per-Run relay holds it.

#### Several sandbox hosts, one per user

`hosts` names each sandbox host and `assign` says whose machines run where
(`local-tools.example.hosts.json`). `sandbox` keeps what a Run may do on every
host (network, egress, image, relay, workspaces, lifetimes); a host adds how to
reach it (`ssh`, `sshLoginCommand`, `sshWaitSeconds`), its previews
(`previewPorts`, `previewCommand`; a host without a `previewCommand` shares
previews only through `sandbox.previewDomain`, below) and its size
(`memoryMiB`, `cpus`, `pids`).

#### Previews through AEEIS (`previewDomain`)

A host that cannot share a port itself (a plain VPS) can still show a Bot's dev
server: set `sandbox.previewDomain` (for example `"aeeis.link"`) and list the
host's `previewPorts` without a `previewCommand`. A preview link is then
`https://p-<random>.<previewDomain>/`. AEEIS answers it itself: it looks the
random id up among the Runs' machines on every host, and carries the visitor's
requests (websockets included) to that port through a relay it starts in the
Run's proxy container, over the SSH connection it already uses for the host.
The host needs no open port, no tunnel and no SSH forwarding.

- Use a domain of its own, not AEEIS's: every preview is a Bot's page, and each
  one gets its own origin under it. Requests for `p-*` hosts never reach the
  AEEIS app, and the app refuses requests from them.
- Point a wildcard at AEEIS: with the Cloudflare tunnel, add the public hostname
  `*.<previewDomain>` to the tunnel with the same service as AEEIS (Cloudflare
  then adds the DNS record). Cloudflare's free certificate covers one level, so
  `p-<random>.aeeis.link` needs nothing more.
- The id is the only key (130 random bits): anyone with the link can open the
  page while the Run's machine is kept. AEEIS checks the id again every 30
  seconds, so a link stops working soon after the machine is released.
- The dev server sees `Host: localhost:<port>` (so dev servers that check the
  host accept it) and `X-Forwarded-Host` with the link's host. It must listen on
  `0.0.0.0` inside the Run's container.
- A Run made before its host had `previewPorts` has no preview port; previews
  start working for new Runs.

- `assign.principals` maps `"<tenant>/<principal>"` (or `"<principal>"` for any
  tenant) to a host; everyone else gets `assign.default`. A Run stays on the
  host its machine was created on, so changing the assignment moves only new
  Runs. A Work Grant's workspace volume lives on one host, so a user moved to
  another host starts that workspace afresh there.
- `assign.existing` is the host that machines made before hosts had names live
  on (default: `assign.default`). Set it to the host the old `sandbox.ssh`
  pointed at when converting a running deployment.
- Each user's machines are labelled as theirs (a hash, not the user's name), and
  a container or workspace volume labelled for someone else is refused. Each
  user's calls queue apart, per host, so one user's long call or waiting host
  never holds up another's tools. `perPrincipal.maxMachines` caps how many
  machines one user has at once across all hosts.

For a plain VPS host: install Docker, give a dedicated user access to it, build
the image there with `npm run sandbox:build -- --host <name>` (or `docker build
-t aeeis-sandbox:3 sandbox/` on the VPS), and put an SSH entry for it in
`secrets/ssh/<name>.conf` with its key and `known_hosts` beside it
(`ssh.example.conf`). The API container reads `/run/aeeis-secrets/ssh/*.conf`.

Production allows local tools only in this shape: every host remote (`ssh` set
on each of `hosts`, or `sandbox.ssh`), network `proxied` or `none`, no
`web-fetch`. Several users (`AEEIS_PRINCIPAL_TOKENS` or `AEEIS_OIDC_ISSUER`)
also need `perPrincipal.maxMachines`. `bin/deploy.sh` runs a startup
gate (`scripts/check-tools.mjs`) in a one-off container before replacing anything:
startup checks, Toolkit plus local tools, and default tools must pass, and each
sandbox host is reported but not required. AEEIS starts without its sandbox
hosts, and its readiness check leaves a host alone while no Run uses it, so an
idle Instabox machine can pause.

#### Publishing to GitHub (`repo-push`)

`repos` in `local-tools.json` lets Bots publish a workspace folder to a GitHub
repository as a `bot/<name>` branch with a draft pull request:

```json
"repos": [{ "name": "sandbox", "url": "https://github.com/x2v-co/aeeis-bots-repo",
            "tokenFile": "/run/aeeis-secrets/github-sandbox.token" }]
```

- The token is a fine-grained personal access token for that repository only,
  with **Contents** and **Pull requests** set to read and write. Put it in
  `secrets/github-sandbox.token` (owner uid 1000, mode 0400). It is read for each
  push and never enters a Run machine: AEEIS copies the files out, commits them
  in a scratch clone and pushes over HTTPS itself.
- Only `bot/` branches are pushed, never with force. Pushing to the same branch
  again adds a commit and keeps the pull request. The base branch
  (`baseBranch`, default `main`) must already exist.
- Every push asks the owner first, unless the Run's Work Grant lists
  `repo-push:<name>` under "不用问就能推送的仓库" (and `repo-push` under tools).
- A push interrupted midway is checked on GitHub (each commit carries an
  `AEEIS-Push:` trailer) before it is ever tried again.
- **Coding tasks can end in a draft PR.** A Run started with acceptance
  requirements and "检查通过后开 PR 到仓库" (`publish: { repo, folder? }`) is
  pushed by AEEIS itself once the independent check passes: one
  `bot/run-<id>` branch per Run, the project in `folder` (default: the branch
  name), and the check results in the PR description. Only checked work is
  pushed; a later revision round adds a commit to the same PR. Approving the
  plan approves the push, so automatic review never clears such a plan; under a
  Work Grant the grant must list `repo-push:<name>`. The block list still wins.
  A failed push does not fail the Run: the result card says why there is no PR.
  AEEIS's own screenshots, `artifacts/source.tar.gz` and `.previous-artifacts`
  are never pushed.

## Sign-in: Google accounts, no shared token

With Google sign-in each person signs in with their own Google account and gets
their own identity; there is no shared `AEEIS_ACCESS_TOKEN`. The server runs the
sign-in itself (authorization code with PKCE): the browser never holds a Google
token, only an HttpOnly, `Secure`, `SameSite=Lax` session cookie
(`__Host-aeeis_session`) that the server signs. Every request re-checks the
signed-in address against the current allow-list, so removing an address takes
effect at once; changing `AEEIS_SESSION_SECRET` signs everyone out.

1. In Google Cloud Console, create an OAuth client of type **Web application**
   with the authorized redirect URI `https://<public host>/auth/google/callback`.
2. Put the client secret and a session secret (`openssl rand -base64 48`) in
   `secrets/` (uid 1000, mode 0400) and set, with `AEEIS_ACCESS_TOKEN` left empty:

```dotenv
AEEIS_ACCESS_TOKEN=
AEEIS_GOOGLE_CLIENT_ID=1234-abc.apps.googleusercontent.com
AEEIS_GOOGLE_CLIENT_SECRET_FILE=/run/aeeis-secrets/google-client-secret
AEEIS_GOOGLE_REDIRECT_URI=https://aeeis.example/auth/google/callback
AEEIS_SESSION_SECRET_FILE=/run/aeeis-secrets/session-secret
# Who may sign in, and as whom. Map the existing owner's address to id "owner",
# tenant "local" to keep everything created before the switch. Gmail addresses and
# Workspace accounts of their own domain need nothing more. Any other address
# also needs "sub" (the sign-in error page shows it): Google verified such an
# address only once, and it may have changed hands since.
AEEIS_GOOGLE_USERS={"you@example.com":{"id":"owner","tenantId":"local","roles":["owner","operator"]}}
# Optional: every verified account of a Google Workspace domain (checked by the
# token's hd claim, not the address), each as its own user google:<sub>.
# AEEIS_GOOGLE_ALLOWED_DOMAINS=example.com
# AEEIS_GOOGLE_DOMAIN_TENANT=example
# AEEIS_GOOGLE_DOMAIN_ROLES=owner
# AEEIS_SESSION_TTL_HOURS=168
# Who to write to about personal data; shown on the public /privacy page.
# AEEIS_PRIVACY_CONTACT=privacy@example.com
```

3. Several users need `perPrincipal.maxMachines` in `local-tools.json` (see
   Bot computer). `AEEIS_TRUSTED_ORIGINS` must include the public origin, as for
   any browser use.

Settings → 成员 lists the people of your tenant: the `AEEIS_GOOGLE_USERS`
entries for it, everyone who has signed in through the allowed domain, and
people a tenant administrator invited. An `operator` is an administrator of its
own tenant; an administrator can invite an address (valid 14 days; with SMTP
set up below the invitee gets a mail, otherwise the page gives a line to pass
on with this deployment's address, taken from `AEEIS_GOOGLE_REDIRECT_URI`),
revoke an invite, name people and make other
members administrators. The invited Google account signs in as `google:<sub>`
with role `owner`. `AEEIS_GOOGLE_USERS` still wins: those people cannot be
invited or managed from the page. One Google account belongs to one tenant;
a small sign-in index (`aeeis_member_index`, or `member-index.json` without
PostgreSQL) holds only address hashes and ids for that. The public `/privacy` page (no sign-in) is the privacy policy
link for the Google consent screen; the home page is `https://<public host>/`.

Invite mails go out over SMTP, from a mailbox you own. With Google Workspace:
turn on 2-Step Verification for the sending mailbox, create an app password at
https://myaccount.google.com/apppasswords, put it in `secrets/smtp-password`
(uid 1000, mode 0400; the spaces Google shows may stay) and set:

```dotenv
AEEIS_SMTP_HOST=smtp.gmail.com
# 465 is TLS from the first byte; 587 uses STARTTLS. AEEIS never signs in without TLS.
AEEIS_SMTP_PORT=465
AEEIS_SMTP_USER=service@example.com
AEEIS_SMTP_PASSWORD_FILE=/run/aeeis-secrets/smtp-password
# Optional: the sender, if not the SMTP user (Workspace must allow it as a "Send mail as" address).
# AEEIS_MAIL_FROM=service@example.com
# AEEIS_MAIL_FROM_NAME=AEEIS
```

A mail that fails (wrong password, server down) does not undo the invite: the
page says why and shows the line to pass on instead. Inviting the same address
again sends the mail again. Without `AEEIS_SMTP_HOST` no mail is sent.

The same mailbox sends routine reports, for the routines whose owner turned on
「发到邮箱」 (off by default). A report goes only to the address its owner signs
in with; a failed mail is tried 5 times and the reason shows on the routine.

Google sign-in cannot be combined with `AEEIS_ACCESS_TOKEN` or OIDC. Machines
(a `/metrics` scraper, scripts) get their own entries in `AEEIS_PRINCIPAL_TOKENS`
beside it, one token per machine; give a scraper only `["operator"]`. A request
that sends `Authorization: Bearer …` is judged by that token alone and never by a
session cookie. Readiness probes (`bin/health.sh`, `bin/deploy.sh`) call
`/readyz`, which needs no credentials. To go back, clear the Google settings and
set `AEEIS_ACCESS_TOKEN` again.

## Network and trust

`netns` owns a stable network namespace shared by API and worker. Worker → API
uses `http://127.0.0.1:4323`; API → worker readiness uses
`http://127.0.0.1:4324/readyz`. Loopback stays allowed in production. The
namespace-holder image is pinned independently, so application releases do not
recreate it. Only API ports are published, on the selected tailnet IPv4 and
host loopback; worker health, PostgreSQL and unauthenticated Temporal gRPC
remain inside Compose. Keep the caller-facing HTTPS proxy/Tailscale Serve URL.

`AEEIS_TRUSTED_INTERNAL_HOSTS` additionally permits HTTP to exact single-label
Docker service names matching `^[a-z0-9][a-z0-9-]{0,62}$`. Dots, wildcards and IP
entries are rejected; loopback is implicit. This exception is used **only** by
`AEEIS_INTERNAL_URL` and `AEEIS_TEMPORAL_WORKER_HEALTH_URL`/worker probes. It does
not relax model URLs, competition model URLs, provider maps or other external
integrations. `AEEIS_TRUSTED_HOSTS` is the separate inbound `/internal/` Host
allowlist; configure it independently if switching to service URLs.

## Release and operations

Thread releases apply additive run-repository migrations `002-threads.sql`,
`003-thread-followups.sql` and `004-thread-shares.sql` after 001 under the existing
migration lock. Rehearse DDL lock duration, preserve the tables on rollback, and
keep old writers away from threaded runs. Defaults are
`AEEIS_THREAD_CONTEXT_BUDGET_BYTES=12288`, `AEEIS_SHARE_TTL_SECONDS=604800` and
`AEEIS_SHARE_MAX_TTL_SECONDS=2592000`; the TTL settings are shared with run links.
See the [thread operator note](../../docs/operations/runbook.md#11-threads-部署与恢复)
for exact limits, backups and reservation/dispatch recovery.

- `bin/deploy.sh` builds the checked-out release (or uses `--no-build`), replays
  all Running AEEIS histories plus a closed sample on the candidate image, starts the stack,
  waits for that build's RUNNING worker, promotes the Worker Deployment Current
  Version, then waits for API readiness. `.current.<stack>.env` is written only after
  success; `.previous.<stack>.env` records the preceding release. A failed deploy may
  already have changed running containers or schemas.
- Before building or pulling, `bin/deploy.sh` removes this release repository's
  commit tags that no `.current.*`/`.previous.*` file records and no container
  (running or stopped) uses, dangling images, and build cache older than
  `AEEIS_BUILD_CACHE_KEEP` (default `72h`). Newer cache above
  `AEEIS_BUILD_CACHE_MAX` (default `4GB`) goes too, least recently used first,
  so several deploys in one day do not pile up. It then refuses to deploy with less
  than `AEEIS_DEPLOY_MIN_FREE_GB` (default 5; `0` skips) free where Docker keeps
  images. Every build adds about 1 GB; without this the disk filled on
  2026-12-04 and both Postgres servers stopped.
- Worker Deployment name equals `AEEIS_TASK_QUEUE`. `AUTO_UPGRADE` keeps workflows
  following the current worker on this single-worker host. Candidate histories
  must replay before upgrades. The gate cannot be bypassed with
  `AEEIS_SKIP_REPLAY`; bootstrap Temporal before the first deploy. Migration
  from an old Compose project needs a separate rehearsal.
- `bin/health.sh` checks API readiness, worker RUNNING and the tailnet API listener.
  `bin/replay.sh <workflow-id>...` exports histories and replays them with the
  current image (or `AEEIS_REPLAY_IMAGE`). Helpers accept `AEEIS_ENV_FILE` to
  select a nondefault env file; the deploy entrypoint always requires its flag.
- `AEEIS_ENV_FILE=/absolute/path/stack.env bin/reconcile-workflows.sh` lists
  Running run workflows with terminal app Runs in dry-run mode. Add `--apply`
  to terminate the exact listed executions. Pause operator retries while applying;
  unknown, paused and waiting Runs are preserved. Status lookup or termination
  failures abort the tool. The API image must include the new internal status route.
- Model transport separates first-byte, idle and overall deadlines. See the
  [ARK investigation and prompt measurements](../../docs/ark-latency.md).
  `AEEIS_MODEL_FIRST_BYTE_TIMEOUT_MS=120000` bounds waiting for the first body
  byte, including headers (1000–600000ms). Headers do not reset this clock.
  After a body byte, `AEEIS_MODEL_IDLE_TIMEOUT_MS=180000` bounds streaming gaps
  (1000–600000ms); reasoning and heartbeats count as activity.
  `AEEIS_MODEL_STREAM_OVERALL_TIMEOUT_MS=900000` bounds each streaming HTTP
  attempt even with activity (1000–1800000ms). `AEEIS_MODEL_TIMEOUT_MS=180000`
  remains the non-streaming full-response deadline. There is no 600s total Run
  deadline. Async advance polling allows 60 minutes per tick; newly scheduled
  Temporal activities allow 65 minutes, with two-hour schedule-to-close. Old
  activity commands retain their prior deadlines through a replay-safe patch.
  Default first-byte retries plus one completed length retry fit this window;
  keep custom timeout/attempt combinations within it.
- `AEEIS_MODEL_MAX_ATTEMPTS=3` includes the first attempt (1–10).
  `AEEIS_MODEL_RETRY_EMPTY_IDLE=1` now enables only zero-byte **first-byte**
  timeout retries, requiring the unchanged idempotency key and body, up to max
  attempts. Set `0` to disable. Exhausted calls remain unknown and need explicit
  reconciliation. No automatic replay follows any body byte, including a
  heartbeat, reasoning delta, malformed frame or HTTP error body. Empty 429/5xx
  responses and pre-byte network errors retain bounded transport retries;
  other 4xx fail immediately. Backoff retains `AEEIS_MODEL_RETRY_BASE_MS=500`
  and `AEEIS_MODEL_RETRY_MAX_MS=10000` with jitter (both 0–60000; max >= base).
  **Billing risk:** zero received bytes are not proof that the provider did no
  work. Even an unchanged key can incur duplicate charges if the provider
  ignores idempotency. AEEIS cannot meter invisible attempts. Automatic model
  fallback is not implemented: it needs durable provider-attempt pins and
  billing/reconciliation records, beyond the current one-provider Run pin.
- `AEEIS_MODEL_MAX_TOKENS=16384` sets the initial output ceiling (1–1000000).
  Planner/repair calls start at min(4096, ceiling); executor/finish/reviewer
  calls use the ceiling or a smaller pin allowance. A completed length retry
  doubles once, bounded by the provider output cap. Optional
  `AEEIS_MODEL_THINKING=enabled|disabled|auto` sends ARK `thinking.type`;
  `AEEIS_MODEL_REASONING_EFFORT=minimal|low|medium|high` sends `reasoning_effort`.
  Leave both **unset** to omit them (empty strings are invalid). Support and
  interactions depend on the actual model; for SG, evaluate `thinking=disabled`
  or `reasoning_effort=low` against output quality before rollout. Controls and
  initial tokens are saved with each call, so reconciliation preserves its
  original body after environment changes.
- Prompts present up to 6000 source chars per phase. CSV retains whole-data
  statistics/schema and samples, large MD/JSON planning uses outline/shape
  summaries, and executors use `sources.csvQuery` or bounded source readers.
  `AEEIS_MAX_NODE_SOURCE_CHARS=12000` / `AEEIS_MAX_RUN_SOURCE_CHARS=36000` bound
  cumulative serialized source-tool results. Page defaults remain 4/12;
  character limits can reserve the final partial finish earlier. New follow-up
  history defaults to 12 KiB, with 2 KiB excerpts and a 16 KiB rendered cap;
  frozen existing snapshots and saved requests are preserved.
- On deploy, update any explicit old values in the stack env (they override
  these defaults), recreate the API and worker, and run the existing Temporal
  replay gate. Inspect `aeeis-model-completion/1` logs for headers/first-byte/
  elapsed milliseconds, prompt chars, max tokens and reported usage;
  `aeeis-model-error/1` adds timeout kind, bytes, attempts and retry decisions.
  Success logs omit prompts/output; provider error excerpts remain bounded and
  credential-redacted. Check duplicate billing with
  the provider using request IDs before authorizing later unknown-call replays.
- Run workflows complete on `succeeded`, `failed` and `cancelled`. `unknown`
  provider outcomes park without polling until explicit reconciliation signals
  `wake`; Temporal still reports a parked workflow as RUNNING. Unchanged active
  advances use durable delays of 1, 2, 4, 8, 16, 30 and 30 seconds, then park
  after eight advances without progress. The counter survives continue-as-new
  and resets on real progress or wake. The workflow patch preserves existing
  histories; older API responses without progress metadata receive the same
  bounded backoff. No-progress metadata is opt-in so older workers retain their
  strict status-only response contract during deployment.
- State files use `AEEIS_STACK`: `.current.<stack>.env`, `.previous.<stack>.env`
  and `.candidate.<stack>.env`. Legacy `.current.env` is read only if its
  `AEEIS_STACK` or build ID identifies this exact stack. New releases use keyed files.
- `bin/backup.sh` dumps AEEIS, Temporal persistence and visibility databases
  online with `pg_dump -Fc`; API, worker and Temporal keep running. Each database
  has a consistent snapshot, but the three snapshots are taken at different
  instants. Archives and hashes are checked in a temporary directory before
  atomic publication; failures exit nonzero. It applies retention and can upload off-host. CN
  backups stay in approved CN storage; SG backups use the approved SG destination.
  Restore the three databases together plus application data as needed.
- `systemd/` supplies stack, backup, health and notification units. The default
  deploy directory is `/opt/aeeis/deploy/stack`; override `AEEIS_DEPLOY_DIR` in
  `/etc/aeeis/<instance>.env` (and `AEEIS_ENV_FILE` for a custom stack env).
  Install after successful acceptance; leave old units disabled. The stack unit
  uses `bin/stack.sh` with project/volume guards and image preflight at boot,
  reads `stack.env` and `.current.<stack>.env`, and waits for the tailnet address.
  Backup and health timers run daily and every 5 minutes.
  Both services use `OnFailure=aeeis-notify@<instance>.service`; set
  `AEEIS_NOTIFY_WEBHOOK` in the protected stack env to receive JSON `{"text":"..."}`
  messages. Webhooks hosted at `open.feishu.cn` or `open.larksuite.com`, or with
  `AEEIS_NOTIFY_FORMAT=feishu`, receive
  `{"msg_type":"text","content":{"text":"..."}}`. Feishu responses must contain
  numeric `code=0` (or `StatusCode=0`); invalid/error responses and transport
  failures log an error without the URL and make `notify.sh` exit non-zero.
  Webhooks bypass proxies (`curl --noproxy '*'`) unless
  `AEEIS_NOTIFY_WEBHOOK_PROXY` explicitly selects a proxy.
  For Telegram set `AEEIS_NOTIFY_TG_BOT_TOKEN` and
  `AEEIS_NOTIFY_TG_CHAT_ID` (text prefixed `[aeeis]`; may be combined with the
  webhook, including when webhook delivery fails). Telegram uses
  `AEEIS_NOTIFY_PROXY`, else the first line of
  `AEEIS_NOTIFY_PROXY_FILE` (default `/etc/notify-failure/proxy`; `KEY=url`
  form accepted) when present. With no target configured, alerts log to the
  journal only. Generic webhook and Telegram delivery remain best effort;
  the notification systemd unit ignores the handler's exit status so it
  preserves the original backup/health failure.
  Follow the runbook's installation steps, including removing the old
  `10-notify.conf` drop-ins now that notifications are in the repo units.
- Optional `AEEIS_POSTGRES_VOLUME`, `AEEIS_TEMPORAL_POSTGRES_VOLUME` and
  `AEEIS_DATA_VOLUME` override the explicit volume names. Foreign project labels
  and legacy-container mounts are rejected; use isolated restored volumes.

For normal operations:

```bash
./bin/health.sh
# Select a custom file for read-only helpers:
AEEIS_ENV_FILE=/REPLACE_WITH_ENV_PATH ./bin/health.sh
# Upgrade after checking out the reviewed commit:
./bin/deploy.sh --env-file ./stack.env
```

## Image preload and CN registry fallback

`bin/images.sh list` prints all refs from Compose config with every profile
enabled (`--profile '*' config --images`), including ops and smoke services. `prepull` tries local images,
`AEEIS_IMAGE_REGISTRY` (if set), `AEEIS_IMAGE_MIRROR` (default `m.daocloud.io`),
then upstream, retagging to the exact Compose ref. A mirror failure never counts
as success. Set `AEEIS_IMAGE_MIRROR=` to skip mirrors. `verify` checks every image
locally; deploy completes both checks before any `up` or container replacement.
Startup uses `--pull never`, so missing images cannot trigger a late pull.

```bash
# Use the same reviewed release and image pins on SG/dev and CN.
AEEIS_ENV_FILE=/REPLACE_WITH_ENV_PATH AEEIS_IMAGE=aeeis:REPLACE_WITH_COMMIT ./bin/images.sh prepull
AEEIS_ENV_FILE=/REPLACE_WITH_ENV_PATH AEEIS_IMAGE=aeeis:REPLACE_WITH_COMMIT ./bin/images.sh save /tmp/aeeis-images.tar
scp /tmp/aeeis-images.tar kk-cn:/tmp/aeeis-images.tar
# On CN, with the production env selected:
AEEIS_IMAGE=aeeis:REPLACE_WITH_COMMIT ./bin/images.sh load /tmp/aeeis-images.tar
```

`images.sh` honors explicit image/registry variables over the selected env and
`.current.<stack>.env`, so a preload can select the candidate release or upgrade hop.
`save` requires all images already local. `load` runs Docker load, retags local
upstream refs when a registry prefix is selected, and verifies the complete set
without pulling. Image tarballs contain code only; never transfer CN data/secrets
overseas. Include each Temporal upgrade-hop image in separate tarballs before
cutover; see the [runbook](../../docs/runbooks/aeeis-production-migration.md).

For TCR, set `AEEIS_IMAGE_REGISTRY=ccr.ccs.tencentyun.com/x2v-co` in the selected
env. Compose prefixes each image repository; leave pins and
`AEEIS_DEPLOY_IMAGE` as repository:tag (e.g. `aeeis:<commit>`). Without a prefix,
fully qualified upstream release refs also work. Publish all repositories under
the selected prefix using the same paths/tags, log in with `docker login`, and
prepull before the maintenance window. Prefixes must have no trailing slash.
Local upstream tarballs can be retagged for TCR without network access.

Run `./bin/selftest.sh` for the mocked deployment, online backup, notification
and systemd checks (including `systemd-analyze verify` when available).
The normal `npm run verify` unit tests also run this selftest, as five parts side by
side; `AEEIS_SELFTEST_PART=guards|gates|state|release|backup ./bin/selftest.sh`
runs one of them (each has its own temporary state).

## Fixture smoke in CI only

`compose.smoke.yml` adds loopback fixture model/projection services in an
**isolated CI stack**. It retains production validation and needs `CI=true`.
Use disposable volumes and an env file with throwaway tokens/passwords and a
direct dummy model key; do not point `_FILE` secrets at missing files. Production
provider placeholders satisfy base-file interpolation and are replaced by the
overlay's fixture URLs. Do not use this path to verify SG/CN production.

```bash
CI=true AEEIS_STACK_SMOKE=1 ./bin/deploy.sh --env-file ./stack.env
CI=true ./bin/smoke.sh
# Teardown this disposable CI project only:
CI=true docker compose -p "$AEEIS_STACK" -f compose.yml -f compose.smoke.yml \
  --env-file stack.env --env-file ".current.$AEEIS_STACK.env" down -v
```

The fixture smoke checks a Temporal Run, a Reminder/projection delivery and
workflow replay. Production acceptance instead requires 401/401/200 token
checks, ready API/worker and one completed run using the real provider, as
specified in the migration runbook.

## Limits

This is a single-host stack without HA. Temporal auto-setup performs schema
checks/upgrades; rehearse supported minor upgrades and restore paths before
reusing older persistence. PostgreSQL physical volumes require a matching
major version. Reminder projections currently need an explicit
`POST /api/collaborations/projections/deliver-pending`; no background delivery
pump or Telegram sink is provided here.
