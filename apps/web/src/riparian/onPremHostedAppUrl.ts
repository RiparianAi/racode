import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { normalizeRiparianServerUrl } from "@t3tools/shared/riparianEdition";

import type { RiparianRuntimeConfig } from "./riparianConfig";

/** The web container bakes a hosted channel or injects its auth mode; `racode serve` does neither. */
function isOnPremHostedStaticWebRuntime(hasHostedChannel: boolean): boolean {
  if (typeof window === "undefined" || window.desktopBridge !== undefined) return false;
  return hasHostedChannel || window.__RIPARIAN_CONFIG__?.authMode === "riparian";
}

function isLoopbackHostForLinkOrigin(hostname: string): boolean {
  return isLocalLoopbackHost(hostname) || hostname.toLowerCase().endsWith(".localhost");
}

/**
 * The origin On-Prem links open at, or `null` when none is trusted. Takes a resolved config because
 * reading it on desktop is synchronous IPC.
 */
export function resolveOnPremHostedAppUrl(
  config: RiparianRuntimeConfig,
  hasHostedChannel: boolean,
): string | null {
  const configuredAuthOrigin = normalizeRiparianServerUrl(config.authBaseUrl);
  // Desktop and `racode serve` pages live at an address other devices may not reach.
  if (!isOnPremHostedStaticWebRuntime(hasHostedChannel)) return configuredAuthOrigin;

  const pageOrigin = normalizeRiparianServerUrl(window.location.origin);
  if (pageOrigin !== null && !isLoopbackHostForLinkOrigin(new URL(pageOrigin).hostname)) {
    return pageOrigin;
  }
  return configuredAuthOrigin ?? pageOrigin;
}

/**
 * Decided by deployment, never by origin: `racode serve` can share its origin with the configured
 * server and still has a local backend.
 */
export function isOnPremHostedStaticApp(hasHostedChannel: boolean): boolean {
  return isOnPremHostedStaticWebRuntime(hasHostedChannel);
}
