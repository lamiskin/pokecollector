# Running Dev and Prod from this fork

This is the fork-specific companion to [DEPLOYMENT.md](DEPLOYMENT.md), which
describes upstream's single-instance install with published images. This fork
cannot use those images — they lack its features — so it publishes and pulls
its own fork images (release procedure: [FORK_RUNBOOK.md](FORK_RUNBOOK.md)
step 6).

Two independent instances run from this checkout as separate Compose projects:
`pokecollector-dev` and `pokecollector-prod`. They share code, never state.

Everything below is the operational companion to [FORK_RUNBOOK.md](FORK_RUNBOOK.md).
Nothing here is run automatically; each step is deliberate.

## What is isolated

| Concern | How |
|---|---|
| Compose project, containers, network | `--project-name pokecollector-<instance>` in `scripts/instance.sh` |
| Database | the project-scoped `postgres_data` volume |
| Media, auth keys, backups | `BACKUPS_DIR`, `AUTH_DIR`, `POKEDEX_IMAGE_DIR`, `SCAN_UPLOAD_HOST_DIR`, `SCAN_TRACE_HOST_DIR` in the instance env file |
| Secrets | separate `.env.dev` / `.env.prod`, never committed |
| Host ports | `BACKEND_PORT` / `FRONTEND_PORT`, including a bind address |
| Exposure | backends stay on loopback; frontends may bind the netbird address, which requires a matching UFW rule and login enabled |
| Outbound side effects | Dev must leave Telegram unset; scanner use is deliberate |

The base Compose file no longer hard-codes container names or relative data
paths, which is what makes two stacks on one machine safe.

## Startup check under podman-compose

`scripts/instance.sh` adds `docker-compose.podman-reset.yml` and
`docker-compose.podman.yml` when it runs podman-compose. podman-compose turns
`depends_on` into a hard Podman requirement, so a finished one-shot
`update-check` would stop the backend and frontend from starting. The check
still runs on `up` (read it with `./scripts/instance.sh <instance> logs
update-check`), and the backend enforces the same guard itself before migrating.
Containers created before this change keep the old requirement until they are
recreated (`down`, then `up -d`).

## First-time setup

```bash
cp .env.dev.example  .env.dev
cp .env.prod.example .env.prod
# edit both: generate POSTGRES_PASSWORD and JWT_SECRET_KEY with
#   openssl rand -hex 32
# set ADMIN_PASSWORD; keep Dev's Telegram values empty
mkdir -p instances/dev/{backups,auth,pokedex-images,scan-uploads,scan-traces,collectorvision,live-scan}
mkdir -p instances/prod/{backups,auth,pokedex-images,scan-uploads,scan-traces,collectorvision,live-scan}
```

`instances/` and the `.env.*` files are gitignored.

### Exposing a frontend on the netbird interface

The backends stay on loopback; the frontend proxies `/api` to the backend inside
the Compose network, so nothing else needs publishing. To reach a UI from other
netbird devices, bind only the frontend:

```bash
# .env.prod
FRONTEND_PORT=100.64.0.10:3000
# .env.dev
FRONTEND_PORT=100.64.0.10:13000
```

Then allow the port on that interface, or UFW's default deny will drop it:

```bash
sudo ufw allow in on wt0 to any port 3000 proto tcp comment 'pokecollector prod'
sudo ufw allow in on wt0 to any port 13000 proto tcp comment 'pokecollector dev'
sudo ufw status numbered
```

Two rules of thumb:

- The bind address is a literal netbird IP. If it changes, `up` fails to start
  the frontend until the env file is updated; check `ip -br addr show wt0`.
- Binding a frontend off loopback exposes an instance with **no login** unless
  `USER_MODE=multi` is set. Set it for Prod before widening access, and confirm
  the login screen appears before relying on the firewall alone.

### Authentication

Prod runs with `USER_MODE=multi` (login required); Dev deliberately does not.
Check with `curl -o /dev/null -w '%{http_code}' http://<host>:<port>/api/collection/`
— 401 means login is enforced, 200 means the instance is open.

A restored database brings its own `users` rows, so the password in `.env.prod`
does **not** apply after a restore. Reset it from inside the instance:

```bash
./scripts/instance.sh prod exec backend \
  python -m scripts.set_admin_password --username admin --password '<new-password>'
```

Then confirm a real login through the frontend, not just the API.

### Native OIDC sign-in

Both instance env examples carry `AUTH_MODE` and the `OIDC_*` settings, but
OIDC stays off while `AUTH_MODE=local`. Native OIDC is optional and
per-instance: configuring Dev never enables it on Prod, and it does not change
the Compose project, volume or media isolation above.

- Start an existing instance in `AUTH_MODE=mixed`, link the administrator from
  Settings, then switch to `oidc-only` if password login should be disabled.
- `oidc-only` refuses to start without an active linked administrator. OIDC
  issuer/redirect URIs must be HTTPS, or plain HTTP only for literal loopback
  development.
- `OIDC_CLIENT_SECRET` belongs only in the private instance env file.

See [OpenID Connect Authentication](OIDC_AUTHENTICATION.md) for provider
registration, account linking, recovery and the security model.

### Installable app and offline queue

Upstream 1.58 adds an optional PWA shell and offline scan queue. Both are off
unless an instance opts in, and neither changes the project, volume or media
isolation above:

- `PWA_ENABLED=true` lets a browser install the app and start it offline. It
  needs a secure origin (HTTPS, or literal loopback for development); setting
  it back to `false` removes an installed service worker.
- `OFFLINE_QUEUE_ENABLED=true` enables the offline scan queue, cached sign-in
  and the Sync center at `/offline`. Switching it off stops the queue and
  leaves already queued items on the device.
- Either flag defaults to off when unset. Recreate the frontend container after
  changing one (`./scripts/instance.sh <instance> up -d --force-recreate`).

Upstream documents the behaviour in [PWA](PWA.md) and
[PWA offline design](PWA_OFFLINE_DESIGN.md).

### Live scan

Live scan (`/scan/live`) captures cards from the camera into a tray and names
them with CollectorVision on the backend. It is off unless an instance opts in.

- **Switch.** `LIVE_SCAN_ENABLED=true` in the instance env file enables the
  `/api/live-scan/*` routes and the page. While it is unset or false, those
  routes answer 404 and the scanner does not offer Live scan. Compose also passes the flag to the
  frontend as `DETECTOR_ENABLED`, which widens the Content-Security-Policy for
  the in-browser card detector (`wasm-unsafe-eval`) at container start. Apply a
  change with `./scripts/instance.sh <instance> up -d`, which recreates the
  containers whose environment changed.
- **Backend image.** `backend/Dockerfile` includes CollectorVision by default
  (`WITH_LIVE_SCAN=true`). The image is about 908 MB with it and about 680 MB
  without. Built with `WITH_LIVE_SCAN=false`, Live scan still captures and
  uploads but cannot name cards live. Compose does not forward that build
  argument, so set it in the instance override,
  `instances/<name>/compose.override.yml`, then rebuild the backend:

  ```yaml
  services:
    backend:
      build:
        args:
          WITH_LIVE_SCAN: "false"
  ```

  ```bash
  ./scripts/instance.sh dev build backend
  ./scripts/instance.sh dev up -d
  ```

- **Catalogue cache.** The image sets `COLLECTORVISION_CACHE=/app/data/collectorvision`
  and seeds an empty cache from `/opt/collectorvision-seed`. The seed is
  whatever catalogue the publisher serves when the image is built (not a
  pinned version). A background job
  refreshes the catalogues every 24 hours (`CV_CATALOG_UPDATE_HOURS`, first run
  about 10 minutes after start). Compose mounts it from
  `COLLECTORVISION_HOST_DIR` (the env examples use `instances/<name>/collectorvision`),
  so refreshed catalogues survive a container recreate.
- **Debug Mode data.** `LIVE_SCAN_DIR` (`/app/data/live-scan`) holds the
  full-frame snapshots Debug Mode keeps per capture. Compose mounts it from
  `LIVE_SCAN_FRAMES_HOST_DIR` (`instances/<name>/live-scan` in the env
  examples). The frames are personal photos: they stay in the instance's own directory.
- **Existing instances.** Before the first deploy that includes these mounts,
  add `COLLECTORVISION_HOST_DIR` and `LIVE_SCAN_FRAMES_HOST_DIR` to the
  instance's env file and create both directories (see the `mkdir` lines
  above): Podman refuses to start a container whose bind-mount source is
  missing.
- **Labelled scan corpus.** Setting `SCAN_CORPUS_DIR` (not set by Compose) and
  turning on the admin's Debug Mode copies each scan's photo into
  `SCAN_CORPUS_DIR/u<user>/<item>/` before the photo is deleted. It is
  evaluated by `scripts/scan_corpus_eval.py`. The corpus holds personal photos:
  keep it in Dev, under the instance's own media path, and enable it on Prod
  only as a deliberate decision.
- **Database.** Startup adds a nullable `scan_job_items.capture_defaults` JSON
  column (`backend/database.py`). It is additive; no manual migration is needed.
  Take the usual backup first, and check schema compatibility before any
  rollback.
- **Offline.** While the connection is down, captures stay in the tray on the
  device and are sent when it returns.

Rollout: enable and exercise Live scan in Dev first, with the same release
digests that Prod will run. Prod turns it on only after that run, by setting
`LIVE_SCAN_ENABLED` in `.env.prod` and recreating the containers. Do not run
test captures against live Prod. Live scan routes require a signed-in user, so
the `USER_MODE=multi` and firewall rules above still apply to it.

## Fork release images

Prod must run the same bytes that were tested in Dev. The Fork Release workflow
(`.github/workflows/fork-release.yml`) builds them from an immutable
`fork-v<version>-<n>` tag, publishes them to GHCR, and records their digests in
the release's `release-manifest.json`. Each backend and frontend image includes
both `linux/amd64` and `linux/arm64` manifests under the same pinned digest.
Published releases are listed in
[`RELEASES.md`](RELEASES.md).

Set the published digests in `.env.prod`. The release ships an already-pinned
`pokecollector.env.example`; copy those two lines rather than retyping them:

```bash
podman pull ghcr.io/<owner>/pokecollector-backend@sha256:<digest>
podman pull ghcr.io/<owner>/pokecollector-frontend@sha256:<digest>
./scripts/instance.sh prod up -d   # pulls anything missing locally
```

A local build is the fallback when the release workflow is unavailable:

```bash
./scripts/instance.sh prod build --no-cache backend frontend
podman image inspect pokecollector-backend:prod pokecollector-frontend:prod \
  --format '{{.Id}} {{.RepoDigests}}'
```

That build is a different artifact from a published release: record its IDs and
do not present it as the release digests.

### Advanced Holo API on a self-hosted origin

The public Advanced Holo publisher (`https://pokecollector.romerg.de`) only
allows its own origin for browser reads. Fork frontend images therefore build
with an empty `VITE_HOLO_EFFECTS_API_BASE_URL` and resolve `/api/holo/...` on the
app's own origin. Every deployment must serve that prefix to the public
publisher: forward the path and query unchanged, send the publisher's `Host`
header, and remove the browser `Origin` header. Keep routing all other `/api/`
paths to the instance frontend. No backend route or database change is
involved.

Example Traefik file-provider objects (the existing app router handles all other
paths; use unique names in each provider file and the deployment's own TLS
settings):

```yaml
http:
  routers:
    router-pokecollector-holo:
      rule: Host(`pokecollector.example.com`) && PathPrefix(`/api/holo/`)
      priority: 100
      entryPoints: [websecure]
      middlewares: [strip-holo-origin]
      service: service-pokecollector-holo
      tls: {}
  services:
    service-pokecollector-holo:
      loadBalancer:
        passHostHeader: false
        servers:
          - url: https://pokecollector.romerg.de
  middlewares:
    strip-holo-origin:
      headers:
        customRequestHeaders:
          Origin: ""
```

## Seed an instance

### Dev

Use an approved one-way copy of a Prod backup, or start empty:

```bash
./scripts/instance.sh dev up -d postgres
./scripts/instance.sh dev exec -T postgres \
  pg_restore -U pokemon -d pokemon_tcg --clean --if-exists < backup.dump
./scripts/instance.sh dev up -d
```

A Dev copy is a snapshot; it never syncs back.

### Prod (first cutover)

The authoritative collection was the old local volume
`pokecollector_postgres_data` (168 rows, 176 copies, 168 own photos, verified
2026-11-03). Its verified backups are in `~/backups/pokecollector/2026-11-03`,
with an off-host copy under `/opt/backups/pokecollector/2026-11-03`. Prod was
seeded from that dump on 2026-11-03; repeat the procedure only when rebuilding
or re-seeding an instance.

1. Take a fresh backup immediately before cutover.
2. Start only the new Prod database, restore into it, then start the app.
3. Verify counts, photos and login before pointing anything at it.
4. Keep the old containers and volume until the new stack is confirmed.

## Day-to-day

```bash
./scripts/instance.sh dev  up -d
./scripts/instance.sh dev  logs -f backend
./scripts/instance.sh prod ps
```

### Recreating containers when the stack runs under systemd

On the current host each instance is supervised by a systemd user unit,
`pokecollector-<instance>-stack.service` (start at boot, health watch). A
container's `conmon` stays in the cgroup of whatever process started it: if
`instance.sh up -d` runs inside a shell hosted by another service (for example
an OpenChamber session), those containers die when that service restarts.

After changing `.env.<instance>` or the pinned images, recreate the containers
through the unit instead:

```bash
systemctl --user restart --no-block pokecollector-prod-stack.service
systemctl --user is-active pokecollector-prod-stack.service
```

The unit runs `instance.sh <instance> down` then `up -d` and waits for the
instance to answer `/api/health` through the frontend. If a killed container is
left in `Stopping` after an interrupted stop: `podman stop -t 3
pokecollector-<instance>_backend_1`, `podman rm -f --depend
pokecollector-<instance>_backend_1`, then start the unit again.

Do not run tests, migrations or experiments against Prod. Schema changes are
rehearsed in Dev first, with a copy of the Dev database taken beforehand.

## Upgrade and release

1. Accept work into `fork/main` and push it.
2. Cut `release/<version>-fork.<n>` from it and freeze the commit.
3. Optionally rehearse: `gh workflow run fork-release.yml --ref <release-branch>
   -f tag=fork-v<version>-<n> -f publish=false`.
4. Push the annotated `fork-v<version>-<n>` tag. The workflow runs the gates,
   publishes the images, and creates the release with the manifest and pinned
   env example.
5. Read the digests from `release-manifest.json` in that release.
6. Deploy those exact digests to Dev, run the migrations and smoke-test.
7. Only then pin the same digests in `.env.prod` and restart Prod.
8. Record the release tag, digests, backup used and verification results.

## Rollback

- Code only, schema compatible: point `.env.prod` back at the previous
  release's digests.
- Schema changed: restore the matching database backup **and** the previous
  images, accepting loss of writes since that backup. Confirm schema
  compatibility before attempting an image-only rollback.
- Never delete the `postgres_data` volume as cleanup.

## Moving Prod to another host

Both instances currently run on the development desktop. To move Prod: copy the
database dump plus `instances/prod` media, set up the target's `.env.prod` with
the release digests and its own ports, and let Compose pull the images. The old
host's data stays until the new one is verified.
