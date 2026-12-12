# RIPARIAN.md — RiparianAi/racode (RA Code) Fork Guide

This repository (`RiparianAi/racode`) is **RA Code (RiparianAi Code)** — RiparianAi's maintained fork of `pingdotgg/t3code`, tailored to work seamlessly with **PCB** and the RiparianAi platform (Cloud, On-Prem, and Air-Gapped). Read this alongside [AGENTS.md](AGENTS.md) before making changes.

## Hard Rules for This Fork

1. **NEVER push or open PRs against `upstream` (`pingdotgg/t3code`).**
   - Always push to `origin` (`RiparianAi/racode`) and pass `--repo RiparianAi/racode` when using `gh`.
   - `gh repo clone` may default `gh` commands to `pingdotgg/t3code` — double-check the target repository every time.
2. **Keep upstream diffs minimal for weekly syncs.**
   - `.github/workflows/sync-upstream.yml` syncs `pingdotgg/t3code` into this fork via PR.
   - Isolate Riparian logic in dedicated directories (`apps/web/src/riparian/`, `apps/mobile/src/riparian/`, `docker/`) and keep edits to upstream files to tiny adapter seams.
3. **Never edit `infra/relay/`.**
   - Upstream's Cloudflare/PlanetScale relay is only used if deploying the upstream cloud relay.
   - Riparian's self-hosted / air-gapped relay is implemented in Go + Postgres inside the companion `RiparianAi/riparian` repository (`internal/relay/`, `internal/ripariancmd/relay.go`).
4. **Support both Cloud and On-Prem / Air-Gapped modes.**
   - **Cloud mode (`authMode: "clerk"`)**: upstream Clerk + relay flow must continue working unchanged.
   - **On-Prem mode (`authMode: "riparian"`)**: runtime `window.__RIPARIAN_CONFIG__` (injected by `docker/t3code-web-entrypoint.sh` into `/config.js`) switches web/mobile/server to Riparian local auth (`GET /api/v1/auth/relay-token`), private-network Go On-Prem Relay URLs, and customer-hosted `/releases/t3code/install.{sh,ps1}` + `/releases/` download links with zero Clerk/Cloudflare/PlanetScale calls.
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

   - **On-Prem edition builds**: run `.github/workflows/riparian-t3code-release.yml` with `edition: onprem`, or build locally with `RIPARIAN_AUTH_MODE=riparian T3CODE_SELF_HOSTED_RELAY=1 vp run --filter t3 build`. `scripts/lib/public-config.ts` strips Clerk keys and the Stage relay URL from On-Prem builds, so they can't fall back to them.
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

## Companion Repository & Container Build

- **Companion repo**: `RiparianAi/riparian` (hosts Riparian local auth, `/api/v1/auth/relay-token`, Go On-Prem Relay, `/releases/t3code/install.{sh,ps1}`, and `deploy/onprem/compose.yaml` / `deploy/airgap/compose.yaml`).
- **Web container**: `docker build -f docker/t3code-web.Dockerfile -t riparian/t3code-web:dev .` serves the static web bundle via Caddy on port `80` and generates `/config.js` at startup from `RIPARIAN_AUTH_MODE`, `RIPARIAN_AUTH_BASE_URL`, and `RIPARIAN_RELAY_URL`.
- **CI runner note**: Upstream workflows in `.github/workflows/ci.yml` target `blacksmith-*` self-hosted runners that are not provisioned on `RiparianAi/racode`, so those jobs will remain queued on fork PRs until replaced or supplemented by a fork workflow on `ubuntu-latest`. Verify typecheck and tests locally (or via the `builder` stage of `docker/t3code-web.Dockerfile`) before merging.
