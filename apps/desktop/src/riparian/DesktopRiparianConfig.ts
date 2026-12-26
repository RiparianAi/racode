import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { desktopDownloadPage } from "@t3tools/shared/cliRelease";
import {
  cloudAuthReturnUrlOptions,
  onPremAuthReturnUrlOptions,
  type ProviderAuthReturnUrlOptions,
} from "@t3tools/shared/providerAuthReturnUrl";
import { RIPARIAN_T3CODE_RELEASES_PATH } from "@t3tools/shared/riparianUpdateFeed";
import {
  getRiparianEditionIdentity,
  normalizeRiparianServerUrl,
  type RiparianEdition,
} from "@t3tools/shared/riparianEdition";

import type { DesktopSettings, RiparianServerUrls } from "../settings/DesktopAppSettings.ts";

type Environment = Readonly<Record<string, string | undefined>>;

/** Variables RA Code On-Prem sets on every backend from its own server config, never from a shell. */
export const RIPARIAN_ONPREM_OWNED_ENV_NAMES = [
  "RIPARIAN_EDITION",
  "RIPARIAN_AUTH_MODE",
  "RIPARIAN_SERVER_URL",
  "RIPARIAN_AUTH_BASE_URL",
  "T3CODE_SELF_HOSTED_RELAY",
  "T3CODE_RELAY_URL",
  "T3CODE_RELEASE_BASE_URL",
] as const;

/** Cloud sign-in and hosted values an On-Prem backend must never inherit from the desktop process. */
const CLOUD_ONLY_BACKEND_ENV_NAME =
  /^(?:(?:T3CODE|VITE|EXPO_PUBLIC)_CLERK_|(?:T3CODE|VITE)_HOSTED_APP_URL$|(?:T3CODE|VITE)_RELAY_CLIENT_OTLP_|VITE_RELAY_OTLP_TRACES_|VITE_T3CODE_RELAY_URL$)/u;

const fromEnvironment = (value: string | undefined) =>
  value?.trim() ? normalizeRiparianServerUrl(value) : null;

/**
 * The one On-Prem server config the renderer and every backend use. A saved value, including a
 * cleared `null`, wins over the environment; the relay defaults to the server's own origin.
 */
export function resolveRiparianServerConfig(
  settings: Pick<DesktopSettings, "riparianServerUrl" | "riparianRelayUrl">,
  env: Environment,
): RiparianServerUrls {
  const savedServer = settings.riparianServerUrl !== undefined;
  const serverUrl = savedServer
    ? (settings.riparianServerUrl ?? null)
    : (fromEnvironment(env.RIPARIAN_SERVER_URL) ?? fromEnvironment(env.RIPARIAN_AUTH_BASE_URL));
  if (serverUrl === null) return { serverUrl: null, relayUrl: null };
  const relayUrl =
    settings.riparianRelayUrl !== undefined
      ? settings.riparianRelayUrl
      : savedServer
        ? null
        : fromEnvironment(env.T3CODE_RELAY_URL);
  return { serverUrl, relayUrl: relayUrl ?? serverUrl };
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The page a build that can't install updates sends people to: On-Prem's configured server, or
 * `null` without one, and the site behind Cloud's own update feed.
 */
export function resolveDesktopManualUpdateDownloadUrl(input: {
  readonly edition: RiparianEdition;
  readonly channel: DesktopUpdateChannel;
  readonly settings: Pick<DesktopSettings, "riparianServerUrl" | "riparianRelayUrl">;
  readonly env: Environment;
  readonly bakedFeedUrl: string;
}): string | null {
  if (input.edition === "onprem") {
    const { serverUrl } = resolveRiparianServerConfig(input.settings, input.env);
    return serverUrl === null ? null : `${serverUrl}/`;
  }
  const feed = URL.parse(input.bakedFeedUrl);
  return feed?.protocol === "https:" && !LOOPBACK_HOSTNAMES.has(feed.hostname)
    ? `${feed.origin}/`
    : desktopDownloadPage(input.channel);
}

/** Web origins this desktop returns provider sign-ins to, from its own configuration only. */
export function desktopProviderAuthReturnUrlOptions(
  edition: RiparianEdition,
  settings: Pick<DesktopSettings, "riparianServerUrl" | "riparianRelayUrl">,
  env: Environment,
  buildHostedAppUrl: string | undefined,
): ProviderAuthReturnUrlOptions {
  return edition === "onprem"
    ? onPremAuthReturnUrlOptions(resolveRiparianServerConfig(settings, env).serverUrl)
    : cloudAuthReturnUrlOptions(env.T3CODE_HOSTED_APP_URL?.trim() || buildHostedAppUrl?.trim());
}

/**
 * Environment changes for a backend this desktop spawns. On-Prem sets its edition, Riparian auth
 * and server URLs (removing them when unset) and removes every Cloud-only value; Cloud changes
 * nothing.
 */
export function riparianBackendEnvPatch(
  edition: RiparianEdition,
  config: RiparianServerUrls,
  env: Environment,
): Record<string, string | undefined> {
  if (edition !== "onprem") return {};
  const cloudOnly = Object.keys(env).filter((name) => CLOUD_ONLY_BACKEND_ENV_NAME.test(name));
  return {
    ...Object.fromEntries(cloudOnly.map((name) => [name, undefined])),
    RIPARIAN_EDITION: edition,
    RIPARIAN_AUTH_MODE: getRiparianEditionIdentity(edition).authMode,
    T3CODE_SELF_HOSTED_RELAY: "1",
    RIPARIAN_SERVER_URL: config.serverUrl ?? undefined,
    RIPARIAN_AUTH_BASE_URL: config.serverUrl ?? undefined,
    T3CODE_RELAY_URL: config.relayUrl ?? undefined,
    // Backends update only from the configured server; without one they have no feed at all.
    T3CODE_RELEASE_BASE_URL:
      config.serverUrl === null ? undefined : `${config.serverUrl}${RIPARIAN_T3CODE_RELEASES_PATH}`,
  };
}

/** Applies a patch where `undefined` removes the variable. */
export function withEnvPatch(
  env: Environment,
  patch: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...env };
  for (const [name, value] of Object.entries(patch)) {
    if (value === undefined) delete next[name];
    else next[name] = value;
  }
  return next;
}

/** Origins whose requests keep the desktop `Origin` header: On-Prem's configured server and relay. */
export function riparianPreservedOrigins(
  edition: RiparianEdition,
  settings: Pick<DesktopSettings, "riparianServerUrl" | "riparianRelayUrl">,
  env: Environment,
): ReadonlyArray<string> {
  if (edition !== "onprem") return [];
  const config = resolveRiparianServerConfig(settings, env);
  return [...new Set([config.serverUrl, config.relayUrl].filter((url) => url !== null))];
}
