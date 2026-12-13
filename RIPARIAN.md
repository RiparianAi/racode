# RIPARIAN.md — RiparianAi/racode (RA Code) Fork Guide

This repository (`RiparianAi/racode`) is **RA Code (RiparianAi Code)** — RiparianAi's maintained fork of `pingdotgg/t3code`, tailored to work seamlessly with **PCB** and the RiparianAi platform (Cloud, On-Prem, and Air-Gapped). Read this alongside [AGENTS.md](AGENTS.md) before making changes.

## Hard Rules for This Fork

1. **NEVER push or open PRs against `upstream` (`pingdotgg/t3code`).**
   - Always push to `origin` (`RiparianAi/racode`) and pass `--repo RiparianAi/racode` when using `gh`.
   - `gh repo clone` may default `gh` commands to `pingdotgg/t3code` — double-check the target repository every time.
2. **Keep upstream diffs minimal for weekly syncs.**
   - `.github/workflows/sync-upstream.yml` syncs `pingdotgg/t3code` into this fork via PR.
   - Isolate Riparian logic in dedicated directories (`apps/web/src/riparian/`, `apps/mobile/src/riparian/`, `docker/`) and keep edits to upstream files to tiny adapter seams.
3. **Never edit `infra/relay/`, except for minimal additive Riparian Cloud changes.**
   - The exception covers small, strictly additive changes the Riparian Cloud relay (`relay.riparianai.dev`) needs, such as the link-status probe `GET /v1/environments/:environmentId/link` (RIP-250). Keep them small so weekly upstream syncs stay easy, and keep on-prem relay features in the companion repo.
   - `infra/relay/` is the Cloudflare/PlanetScale cloud relay. It serves upstream's cloud and the Riparian Cloud Stage and Prod relays; it is not used on-prem or air-gapped.
   - Riparian's self-hosted / air-gapped relay is implemented in Go + Postgres inside the companion `RiparianAi/riparian` repository (`internal/relay/`, `internal/ripariancmd/relay.go`).
4. **Support both Cloud and On-Prem / Air-Gapped modes.**
   - **Cloud mode (`authMode: "clerk"`)**: upstream Clerk + relay flow must continue working unchanged.
   - **On-Prem mode (`authMode: "riparian"`)**: runtime `window.__RIPARIAN_CONFIG__` (injected by `docker/t3code-web-entrypoint.sh` into `/config.js`) switches web/mobile/server to Riparian local auth (`GET /api/v1/auth/relay-token`), private-network Go On-Prem Relay URLs, and customer-hosted `/releases/racode/install.{sh,ps1}` + `/releases/` download links with zero Clerk/Cloudflare/PlanetScale calls.
   - **On-Prem `t3 connect` (any On-Prem edition signal in `packages/shared/src/riparianEdition.ts`, such as `RIPARIAN_AUTH_MODE=riparian`)**: the CLI signs in with Riparian's device flow (`POST /api/v1/auth/device/{start,token}`, approved at `<server>/auth/device`), keeps a relay-only `rip_drt_` refresh token bound to that server and relay, and pairs with the Go relay over a LAN/VPN endpoint instead of a Cloudflare tunnel. Riparian logic lives in `apps/server/src/cloud/riparianCliAuth.ts`, with small seams in `publicConfig.ts`, `CliTokenManager.ts`, `CloudLink.ts`, `cli/connect.ts` and `cli/up.ts`:

     ```sh
     RIPARIAN_AUTH_MODE=riparian \
     RIPARIAN_AUTH_BASE_URL=https://riparian.example.com \
     T3CODE_RELAY_URL=https://riparian.example.com:8091 \
     T3CODE_SELF_HOSTED_RELAY=1 \
     T3CODE_CONNECT_ENDPOINT_URL=http://<this-machine-ip>:3773 \
     t3 up --connect --lan
     ```

     These settings are saved to `service.env`, so later `t3 connect status`, `unlink` and `logout` in a fresh shell, and the background service, use the same server. `RIPARIAN_AUTH_BASE_URL` and `T3CODE_RELAY_URL` must be HTTPS, or HTTP on a private or loopback address.

   - **On-Prem edition builds**: run `.github/workflows/riparian-t3code-release.yml` with `mode: onprem-release` (see [Stage Publishing](#stage-publishing)), or build locally with `RIPARIAN_AUTH_MODE=riparian T3CODE_SELF_HOSTED_RELAY=1 vp run --filter t3 build`. `scripts/lib/public-config.ts` strips Clerk keys and the Stage relay URL from On-Prem builds, so they can't fall back to them.
5. **Trademarks & Branding.**
   - Follow [TRADEMARK.md](TRADEMARK.md): upstream's MIT license covers source code only, not T3 Code trademarks or branding. Do not ship T3 Code marks in customer-facing RiparianAi releases.
   - Customer-facing branding ("RA Code" / "RiparianAi Code" / "RA Connect") is isolated via `packages/shared/src/riparianBrand.ts`, `apps/web/src/riparian/gtCompat.tsx`, the desktop/mobile `i18n/messages.ts` seams, and the RA Code icons in `assets/prod/` + `apps/web/public/` so weekly upstream merges stay low-conflict.
   - Desktop side-by-side identity is isolated from upstream T3 Code via bundle/app ID `ai.riparian.racode`, Electron userData `racode-v2`/`racode-dev`, default home `~/.racode`, URL scheme `racode://`/`racode-dev://`, and CLI shim `racode` so both apps can stay installed and run simultaneously.
   - RA Code ships as two build-time editions (ADR-0101): **Cloud** (`RA Code`, Clerk) and **On-Prem** (`RA Code On-Prem`, Riparian sign-in, no Clerk code). Set `RIPARIAN_EDITION=cloud|onprem` (or `--edition` on `scripts/build-desktop-artifact.ts`); every other value fails the build. Every identity both editions need apart (app ID, userData, home, WSL home, scheme, CLI command, Linux names, installer names) comes from `getRiparianEditionIdentity` in `packages/shared/src/riparianEdition.ts`. On-Prem keeps Clerk behind `.onprem` adapter seams (`apps/desktop/src/riparian/`, `apps/web/src/riparian/clerkCompat.onprem.tsx`) that the Vite configs alias in, stamps `riparian-edition.json` in each bundle, and packaging rejects a mismatched stamp or any Clerk code.

## Riparian Update Feeds

- RA Code updates only from Riparian's flat release folders (V2 ADR-0102): Cloud reads `/releases/t3code/{stable,nightly}/` on its baked feed (Stage offers Nightly, Prod only Stable), and On-Prem reads only `<configured server>/releases/t3code/`, making no update request at all until a server is configured, whatever `T3CODE_RELEASE_BASE_URL` says.
- Desktop `latest*.yml` manifests must carry a detached `.sig` (`v1 <kid> <base64>`) signing `"riparian-racode-update-v1\n<edition>\n<manifest name>\n" + <manifest bytes>` with a key in `apps/desktop/keys/<set>.pub` (Ed25519). CLI `SHA256SUMS` must carry `SHA256SUMS.sig` from a key in `apps/server/keys/<set>.pub` (ECDSA P-256), and every archive must stamp both `riparian-edition.json` and `client/riparian-edition.json`.
- `RIPARIAN_KEY_SET=stage|prod` picks the keys, feed and Nightly availability together; a `RIPARIAN_RELEASE=1` build fails without committed keys. Without keys every update check fails closed. See `scripts/lib/riparian-update-config.ts`.
- No update path ever downgrades, follows a redirect off the feed, or contacts GitHub, `t3.codes` or `registry.npmjs.org`.

## Stage Publishing

`.github/workflows/riparian-t3code-release.yml` publishes RA Code into Riparian's Stage release bucket, following the shared R2 contract in V2's `docs/runbooks/stage-nightly-publishing.md` (ADR-0115). Stage deploys from `RiparianAi/riparian` then sync it to `https://app.riparianai.dev/releases/t3code/<channel>/`.

- **Nightly:** every push to `main` that is still `main`'s tip builds the Cloud edition as `X.Y.Z-nightly.YYYYMMDD.N` on four GitHub-hosted platforms, signs it, and publishes `t3code/nightly/builds/<version>/` and `t3code/nightly/CURRENT.json`. `X.Y.Z` is `PATCH + 1` above the highest of `apps/desktop/package.json`, any `vX.Y.Z` tag and any `riparian-stage-vX.Y.Z` tag (`scripts/riparian/nightly-version.sh`), so a nightly always sorts above the last Stage stable. If a promotion tags that `X.Y.Z` or higher while a nightly builds, that nightly isn't published, and the next push publishes one above it.
- **Stage stable:** a manual `promote-stable` run picks a nightly, waits for approval, rebuilds its commit as `X.Y.Z` (stable builds carry no Nightly branding), publishes `t3code/stable/`, and tags the commit `riparian-stage-vX.Y.Z`. These fork-only tags never collide with upstream's `vX.Y.Z`.
- **On-Prem:** a manual `onprem-release` run (with `version` and a `tag` of `v<version>` or `v<version>-<suffix>`) publishes a GitHub Release, with no signing keys or R2 access. `key_set` picks the keys the build trusts: `prod` (the default) fails in `plan` until `apps/desktop/keys/prod.pub` and `apps/server/keys/prod.pub` hold Riparian V2's `desktop/keys/prod.pub` and `internal/releasekeys/release.pub`, and `stage` builds a prerelease labeled as not for production. Riparian V2 signs the release's `latest*.yml` and `SHA256SUMS` itself (V2 ADR-0121) and pins only a `prod` one; a Stage-keyed build trusts only Stage keys, so pinning it would ship clients that reject production updates. The job creates the release as a draft and publishes it once every asset is up, refuses to change a published release or a tag on another commit, never marks it GitHub's Latest, and prints the `SHA256SUMS` digest for V2's `pin.json` in the run summary. With `draft_only`, the run stops at the draft: GitHub creates no tag until someone publishes it, and the run's `release-unsigned` artifact expires after a day instead of seven.

Desktop builds are not OS code signed on Stage, so macOS and Windows may show Gatekeeper or SmartScreen prompts. The Riparian update signatures still verify.

### Trust boundary

- The workflow runs only on `push` to `main` and `workflow_dispatch`, never for pull requests, and its default token is read-only.
- Builds, installs and the release check (`assemble_and_verify`) run with no credentials. Each signing or publishing job runs in its own `main`-only environment, checks out only `scripts/riparian` and the public keys from the workflow's own `main` commit, installs nothing, and treats the build artifacts as data.
- Only `record_stable_tag` and `publish_onprem_release` can write to the repository, and neither checks out code.
- Secrets live only in environments. A job in a **called** workflow gets an environment's secret only when the caller passes it by name, so any future environment job in `release-desktop.yml` must declare the secret under `on.workflow_call.secrets` and every caller must pass `NAME: ${{ secrets.NAME }}` (never `secrets: inherit`). Today every signing and publishing job lives in `riparian-t3code-release.yml` itself, and the release builds pass `release-desktop.yml` no secrets.
- `.github/scripts/riparian-release-workflow.test.cjs` checks all of this, and `validate_release_tooling` runs it, with every `scripts/riparian` test, before any build.

### Environments

All five allow only the `main` branch. Secrets come from 1Password and are copied on stdin, never through files or logs.

| Environment             | Holds                                                                                                                                                               | Used by                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `stage-stable-approve`  | Required reviewer `mschoen79`; no secrets                                                                                                                           | `approve_stable_promotion`                  |
| `stage-desktop-signing` | `DESKTOP_UPDATE_SIGNING_KEY_PEM` (Ed25519, 1Password Environment `Riparian Stage - Nightly Signing`)                                                                | `sign_desktop_manifests`                    |
| `stage-release-signing` | `RELEASE_SIGNING_KEY`, `RELEASE_SIGNING_PASSWORD` (Cosign P-256, same Environment)                                                                                  | `sign_checksums`                            |
| `stage-nightly-publish` | `STAGE_RELEASES_R2_ACCESS_KEY_ID`, `STAGE_RELEASES_R2_SECRET_ACCESS_KEY`, `STAGE_RELEASES_R2_ENDPOINT`; variable `STAGE_RELEASES_R2_BUCKET=riparian-stage-releases` | `publish_nightly_r2`                        |
| `stage-stable-publish`  | The same R2 secrets and variable                                                                                                                                    | `verify_stable_source`, `publish_stable_r2` |

The R2 token is RA Code's own (`riparian-stage-racode-publish`, Object Read & Write on `riparian-stage-releases` only), kept in the 1Password item `Riparian Stage - RA Code Nightly Publish` in the `Riparian - Stage` vault, so it can be rotated and audited apart from `RiparianAi/riparian`'s. R2 tokens can't be limited to a prefix, so the split between `t3code/nightly/`, `t3code/stable/` and other apps rests on `main`-only workflow code, the `Protect main` ruleset and the approval gate. A leaked R2 token still can't forge a build: clients and the Stage deploy check signatures made with keys that live in other environments.

To provision or rotate (needs `gh` admin access and the 1Password service account wrapper; never print a value):

```sh
repo=RiparianAi/racode
for env in stage-stable-approve stage-desktop-signing stage-release-signing stage-nightly-publish stage-stable-publish; do
  jq -n '{deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}}' \
    | gh api -X PUT "repos/$repo/environments/$env" --input -
  gh api -X POST "repos/$repo/environments/$env/deployment-branch-policies" -f name=main -f type=branch
done
# Required reviewer on the approval gate (mschoen79's user id is 3588956).
jq -n '{reviewers: [{type: "User", id: 3588956}], prevent_self_review: false, deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}}' \
  | gh api -X PUT "repos/$repo/environments/stage-stable-approve" --input -
# Copy each secret from 1Password on stdin, for example:
~/.config/op/with-service-account.sh op read "op://Riparian - Stage/Riparian Stage - RA Code Nightly Publish/<field>" \
  | gh secret set STAGE_RELEASES_R2_ACCESS_KEY_ID --repo "$repo" --env stage-nightly-publish
gh variable set STAGE_RELEASES_R2_BUCKET --repo "$repo" --env stage-nightly-publish --body riparian-stage-releases
gh secret list --repo "$repo" --env stage-nightly-publish
```

Repeat the secret copy for each name and environment in the table. The workflow (`gh workflow view riparian-t3code-release.yml --repo RiparianAi/racode`) must be enabled before the merge whose push should publish the first nightly: GitHub doesn't replay pushes made while a workflow was disabled.

### Promote a nightly to Stage stable

1. Run **Riparian T3 Code Release** on `main` with `mode: promote-stable`. Leave `nightly_version` empty to promote the nightly `t3code/nightly/CURRENT.json` names, or set it to promote an older one that's still in R2. If that run's `nightly-pointer` artifact has expired (90 days), also set `commit`. Set `version` only to jump to a higher `X.Y.Z`.
2. `plan` resolves the nightly from a successful `push` run's `nightly-pointer` artifact, checks its commit is on `main`, and works out the stable version. The run then waits in `stage-stable-approve`: check the nightly, commit and version in the run, then approve or reject. A rejected run builds and signs nothing.
3. `verify_stable_source` checks the nightly is still in R2 with a valid signature, is still the current nightly (unless you named it), and that the stable version is higher than Stage stable's. The run then rebuilds the commit, signs it, publishes `t3code/stable/`, and tags `riparian-stage-vX.Y.Z`.

Stage serves `/releases/t3code/stable/` from `t3code/stable/CURRENT.json` once `RiparianAi/riparian`'s Stage deploy syncs that channel; until then a promotion lands, verified, in R2 only.

### Verify Stage

Customers install and run `racode`. Riparian maps public `/releases/racode/racode-*` archives to the original `t3-*` names in signed checksum lists. The `t3code` storage prefix, original URLs and executable remain compatible with earlier installations.

After a nightly run, deploy Stage from `RiparianAi/riparian` (`./scripts/deploy.sh --env stage`), then:

```sh
base=https://app.riparianai.dev/releases/racode/nightly
tmp="$(mktemp -d)"; cd "$tmp"
for f in latest.yml latest-mac.yml latest-linux.yml latest-linux-arm64.yml SHA256SUMS; do
  curl -fsS "$base/$f" -o "$f" && curl -fsS "$base/$f.sig" -o "$f.sig"
done
grep '^version:' latest-mac.yml                                   # the version in t3code/nightly/CURRENT.json
node "$REPO/scripts/riparian/sign-update-manifests.mjs" verify --dir . --edition cloud --keys "$REPO/apps/desktop/keys/stage.pub"
tr -d '\r\n ' < SHA256SUMS.sig | openssl base64 -d -A > SHA256SUMS.sig.bin
openssl dgst -sha256 -verify "$REPO/apps/server/keys/stage.pub" -signature SHA256SUMS.sig.bin SHA256SUMS
bin="$(mktemp -d)"
curl -fsSL "$base/install.sh" | HOME="$(mktemp -d)" RACODE_BIN_DIR="$bin" sh && "$bin/racode" --version
```

`$REPO` is this repository's checkout. Check `https://app.riparianai.dev/releases/racode/install.sh` and both `install.ps1` the same way.

### Roll back

- **A bad nightly or stable in R2:** point `t3code/<channel>/CURRENT.json` back at a snapshot that's still kept, by copying its values into a new `CURRENT.json` and uploading it with the RA Code R2 token, then redeploy Stage. For a nightly, first remove `/srv/riparian/releases/desktop/t3code/nightly/.riparian-nightly-version` on the Stage host, since the deploy never replaces a newer version with an older one (V2's Stage nightly runbook). The next nightly publishes over it as usual. A stable fix ships as a higher promotion; never move or delete a `riparian-stage-v*` tag.
- **Stop publishing:** disable the workflow (`gh workflow disable riparian-t3code-release.yml --repo RiparianAi/racode`), or delete the R2 secrets from `stage-nightly-publish` and `stage-stable-publish`.
- **A leaked key or token:** revoke it (Cloudflare for R2, V2's Stage signing keys runbook for the signing keys), replace it in 1Password, and copy it to the environments again.

## Companion Repository & Container Build

- **Companion repo**: `RiparianAi/riparian` (hosts Riparian local auth, `/api/v1/auth/relay-token`, Go On-Prem Relay, `/releases/racode/install.{sh,ps1}`, and `deploy/onprem/compose.yaml` / `deploy/airgap/compose.yaml`).
- **Web container**: `docker build -f docker/t3code-web.Dockerfile -t riparian/t3code-web:dev .` serves the static web bundle via Caddy on port `80` and generates `/config.js` at startup from `RIPARIAN_AUTH_MODE`, `RIPARIAN_AUTH_BASE_URL`, and `RIPARIAN_RELAY_URL`.
- **CI runner note**: Upstream workflows in `.github/workflows/ci.yml` target `blacksmith-*` self-hosted runners that are not provisioned on `RiparianAi/racode`, so those jobs will remain queued on fork PRs until replaced or supplemented by a fork workflow on `ubuntu-latest`. Verify typecheck and tests locally (or via the `builder` stage of `docker/t3code-web.Dockerfile`) before merging.

## Stage Cloud Sign-In & Relay Verification

Use this to check that the RA Code cloud edition signs in on Stage, pairs a machine with `t3 connect`, and loses its session within 30 seconds when the link is revoked. Stage secrets live in the 1Password vault **Riparian - Stage** (items `Riparian Stage - Cloudflare`, `- PlanetScale`, `- Axiom` and `- Clerk Product`). Read them with `op read` into the environment of the command that needs them. Never paste them into logs, PRs or Linear.

### Stage endpoints and public config

| Setting                   | Stage value                                                                 |
| ------------------------- | --------------------------------------------------------------------------- |
| Clerk instance            | `honest-satyr-8735.clerk.accounts.dev` (`vars.STAGE_CLERK_PUBLISHABLE_KEY`) |
| Clerk JWT template        | `t3-relay`, claims `{"aud":"t3-code-relay"}`                                |
| Clerk CLI OAuth client    | `Nit5dsbezByDesI0` (`vars.STAGE_CLERK_CLI_OAUTH_CLIENT_ID`)                 |
| Cloud relay               | `https://relay.riparianai.dev` (`vars.STAGE_RELAY_URL`)                     |
| Hosted web app            | `https://code.riparianai.dev` (`vars.STAGE_HOSTED_APP_URL`)                 |
| Install and download base | `https://app.riparianai.dev` (`vars.STAGE_INSTALL_BASE_URL`)                |

### 1. Stage Clerk settings

Check these in the Clerk Dashboard for the Stage instance, or with the Backend API using the Stage secret key:

- Native API is on, and the native SSO redirect allowlist has `racode://app/` and `racode-dev://app/`.
- `allowed_origins` (`PATCH https://api.clerk.com/v1/instance`) includes `racode://app`, `racode-dev://app`, `https://code.riparianai.dev`, `https://app.riparianai.dev` and `riparian://renderer`. Send the full list, because the PATCH replaces it.
- The `t3-relay` JWT template exists.
- OAuth application `Nit5dsbezByDesI0` is public, allows `http://127.0.0.1:34338/callback`, has scopes `openid profile email offline_access`, and has **Device authorization grant** on.

### 2. Hosted web app (`code.riparianai.dev`)

The web bundle bakes its public config in at build time. Build it with `VITE_CLERK_PUBLISHABLE_KEY`, `VITE_CLERK_JWT_TEMPLATE=t3-relay`, `VITE_CLERK_CLI_OAUTH_CLIENT_ID=Nit5dsbezByDesI0`, `VITE_T3CODE_RELAY_URL=https://relay.riparianai.dev`, `VITE_HOSTED_APP_URL=https://code.riparianai.dev`, `VITE_RIPARIAN_INSTALL_BASE_URL=https://app.riparianai.dev` and `VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL=https://app.riparianai.dev/`.

Build with `vp run --filter @t3tools/web build`. `code.riparianai.dev` is the assets-only Worker `riparian-code-stage`, which has no config in this repository. Upload `apps/web/dist` with Wrangler and a throwaway config that keeps the live settings:

```jsonc
{
  "name": "riparian-code-stage",
  "compatibility_date": "2026-05-01",
  "assets": { "directory": "./dist", "not_found_handling": "single-page-application" },
  "workers_dev": false,
  "preview_urls": false,
  "routes": [{ "pattern": "code.riparianai.dev", "custom_domain": true }],
}
```

Note the current version under Workers → `riparian-code-stage` → Deployments before you deploy, and roll back to it if the site breaks.

Check: `https://code.riparianai.dev/connect#state=probe&challenge=probe&port=34338` stays on `/connect`. If it redirects to `/`, the bundle was built without the CLI OAuth client ID.

### 3. Stage cloud relay (`relay.riparianai.dev`)

The relay is the Alchemy app in `infra/relay/`, deployed from a workstation, not from CI. Before deploying:

1. Export the credentials from the **Riparian - Stage** vault: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, `PLANETSCALE_API_TOKEN_ID`, `PLANETSCALE_API_TOKEN` and `PLANETSCALE_ORGANIZATION`, `AXIOM_TOKEN` and `AXIOM_ORG_ID`, and `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` from Clerk Product.
2. Export the Stage overrides. They are not secret, but the Worker stores them as secret bindings, so you can't read them back from Cloudflare. A missing one falls back to upstream's production defaults, which can resize or re-create the database:

   ```sh
   CLERK_JWT_AUDIENCE=t3-code-relay
   RELAY_OWNER_STAGE=stage
   PLANETSCALE_DATABASE_NAME=t3coderelay-stage
   PLANETSCALE_CLUSTER_SIZE=PS_5
   PLANETSCALE_REPLICAS=0
   HYPERDRIVE_CONNECTION_LIMIT=20
   ACCOUNT_EMAIL_ENABLED=false
   APNS_ENABLED=false
   RELAY_OBSERVABILITY_MINIMAL=true
   RELAY_DOMAIN=relay.riparianai.dev
   RELAY_API_ZONE_NAME=riparianai.dev
   RELAY_TUNNEL_ZONE_NAME=racoderelay.io
   ```

   Set `T3CODE_RELAY_CLIENT_CONFIG_ENV` to a file outside the repository, so the deploy doesn't write relay tracing tokens into the root `.env`.

3. Note the live version of the Worker `t3coderelay-api-stage-ojrvtwmihtgmcw65` (Workers → Deployments) as the rollback target.
4. From `infra/relay/`, run `alchemy plan --stage stage --no-input`, and add `--detailed --include <resource>` for anything other than the `Api` Worker that shows a change. Upstream syncs bring new migrations, bindings and tokens, so expect additive changes. Stop if a resource would be replaced or the database settings differ.
5. Deploy with `vp run --filter t3code-relay deploy --stage stage --yes --no-input` (no `--` before the flags, or Alchemy reads them as the config path).
6. Roll back by promoting the noted version under Workers → Versions, or by redeploying the previous commit. Migrations only add, so an older Worker still runs against the newer schema.

Then check:

```sh
curl -fsS https://relay.riparianai.dev/health
curl -fsS https://relay.riparianai.dev/openapi.json | grep -c '/v1/environments/{environmentId}/link'
curl -sS -i -H "Authorization: Bearer invalid" https://relay.riparianai.dev/v1/environments/env_probe/link
```

The last command must return `401` with `cache-control: no-store` and `"reason":"not_authorized"`. A `404` means the relay predates the link-status probe, and hosts then skip revocation checks for 15 minutes.

### 4. Fresh cloud-edition install

1. Leave `~/.t3` and the upstream T3 Code app alone. Move any existing `~/.racode` and `~/Library/Application Support/racode-v2` aside, and restore them afterwards.
2. Build the desktop app and CLI from the branch with the Stage public config: `T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE=t3-relay`, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=Nit5dsbezByDesI0`, `T3CODE_RELAY_URL=https://relay.riparianai.dev`, `T3CODE_HOSTED_APP_URL=https://code.riparianai.dev`, plus the `VITE_RIPARIAN_*` URLs from step 2. Record the commit SHA and version.
3. Launch RA Code, click **Sign in to RA Connect**, and sign in with a Stage Clerk test account. The browser hands back through `racode://app/...`. Check that the avatar shows, the console has no CSP errors, and **Manage account → RA Connect** lists environments from the Stage relay.

### 5. Pair a machine with `t3 connect`

1. Use a throwaway home: `STAGE_HOST_DIR="$(mktemp -d /tmp/racode-stage-host.XXXXXX)"`, and pass `--base-dir "$STAGE_HOST_DIR"` to every command. Unset any `T3CODE_*` overrides, so that you test the values baked into the build.
2. If `~/Library/LaunchAgents/com.t3tools.t3code.service.plist` exists, upstream T3 Code owns that service label. Run `<cli> connect link --base-dir "$STAGE_HOST_DIR"` and then `<cli> serve --base-dir "$STAGE_HOST_DIR" --no-browser`, instead of the bare `<cli> connect`, which installs a service.
3. Check that the printed sign-in URL starts with `https://code.riparianai.dev/connect#`, not `https://app.t3.codes`. Approve it in a browser that is signed in to Stage. Run `connect link` in a terminal the first time, because it asks before installing the relay client.
4. `<cli> connect status --base-dir "$STAGE_HOST_DIR" --json` reports `linked: true` and the Stage relay URL. RA Code then lists the machine and can open it through the relay. Wait until `status` reports the machine reachable before you open it: a Mac that looks up the new `stage-*.racoderelay.io` host too early caches the miss for up to 40 minutes (RIP-280).
5. For SSH or headless hosts, `<cli> connect login --headless` signs in with the Clerk device authorization grant.

### 6. Revocation within 30 seconds

1. Keep RA Code connected to the paired machine.
2. From a different client (for example `https://code.riparianai.dev` → **Manage account** → **RA Connect**), deregister the machine. Note the time as T0.
3. Watch `<cli> connect status --base-dir "$STAGE_HOST_DIR" --json` until it reports `revoked: true` (T1). Watch RA Code until the session drops (T2).
4. Both T1 − T0 and T2 − T0 must be at most 30 seconds. Hosts poll the link status every 15 seconds while a cloud-connect session is active, and the relay checks the credential uncached. A probe with the old credential must return `401`.

### Cleanup

Stop the `serve` process. Run `<cli> connect logout --base-dir "$STAGE_HOST_DIR"`, plus `<cli> service uninstall --base-dir "$STAGE_HOST_DIR"` if a service was installed. Then remove `$STAGE_HOST_DIR`, quit RA Code, and restore the moved `~/.racode` and `racode-v2` folders.

## Upstream sync notes

- `apps/desktop/src/app/DesktopClerk.ts` checks `appSchemePrefix` on `second-instance` to avoid prompting for a channel switch on Clerk OAuth callbacks — keep passing `environment.riparianEdition` to `ElectronProtocol.getDesktopScheme(...)` there and keep `racode://` in `DesktopClerk.test.ts`.
- RA Code's `BootService.install` intentionally omits `allowDowngrade` (never downgrades); when upstream adds `service.install({ allowDowngrade: true })` in `apps/server/src/cloud/bootService.test.ts` for non-downgrade cases (e.g. preflight checks), drop the option.
- On macOS, pristine `upstream/main` currently has 4 `apps/server` `effect-tsgo` errors (`WorkflowStore.ts:1128`, 3 in `packages/source-control-tanstack-source`) and 3 CLI test failures (`invocation.test.ts`, `triage.test.ts` `/var` vs `/private/var` paths) — verify against a pristine `upstream/main` worktree if still present.
