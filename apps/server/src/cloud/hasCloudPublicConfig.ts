import { normalizeRiparianServerUrl } from "@t3tools/shared/riparianEdition";
import { RIPARIAN_CLOUD, parseKeySet } from "@t3tools/shared/riparianCloud";

import { isRiparianAuthMode } from "./riparianCliAuth.ts";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;

export function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

export const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? RIPARIAN_CLOUD[parseKeySet(process.env.RIPARIAN_KEY_SET)].relayUrl
    : (normalizeRiparianServerUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");

export const buildTimeClerkPublishableKey = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);

export const buildTimeClerkCliOAuthClientId = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__,
);

export function computeHasCloudPublicConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const envRelayUrl = normalizeRiparianServerUrl(env.T3CODE_RELAY_URL ?? "");
  // On-Prem sign-in needs no Clerk keys; a missing relay URL fails when it's read.
  if (isRiparianAuthMode(env)) {
    return envRelayUrl !== null || !env.T3CODE_RELAY_URL?.trim();
  }
  const relayUrl = env.T3CODE_RELAY_URL?.trim() ? envRelayUrl : buildTimeRelayUrl;
  if (!relayUrl) {
    return false;
  }
  return Boolean(
    (env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() || buildTimeClerkPublishableKey) &&
    (env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || buildTimeClerkCliOAuthClientId),
  );
}

export const hasCloudPublicConfig = computeHasCloudPublicConfig();
