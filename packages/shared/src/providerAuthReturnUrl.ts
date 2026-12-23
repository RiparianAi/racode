import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";
import { isLoopbackHost } from "./preview.ts";
import { normalizeSecureRelayUrl } from "./relayUrl.ts";
import { normalizeRiparianServerUrl, RIPARIAN_DESKTOP_SCHEMES } from "./riparianEdition.ts";

const DESKTOP_PROTOCOLS = [...RIPARIAN_DESKTOP_SCHEMES, "t3code", "t3code-dev"].map(
  (scheme) => `${scheme}:`,
);

export interface ProviderAuthReturnUrlOptions {
  /** Web origins this surface's own configuration trusts, never ones read from a return URL. */
  readonly allowedOrigins?: ReadonlyArray<string | null | undefined>;
  /** Whether upstream's hosted app is trusted; defaults to `true`. */
  readonly allowDefaultHostedOrigin?: boolean;
}

function normalizeHostedAppOrigin(value: string): string | null {
  const origin = normalizeSecureRelayUrl(value);
  if (origin === null) return null;
  const url = new URL(origin);
  return url.protocol === "https:" || isLoopbackHost(url.hostname) ? origin : null;
}

/** Cloud trusts its configured hosted app: HTTPS, or HTTP on loopback only. */
export function cloudAuthReturnUrlOptions(
  hostedAppUrl: string | null | undefined,
): ProviderAuthReturnUrlOptions {
  const origin = hostedAppUrl ? normalizeHostedAppOrigin(hostedAppUrl) : null;
  return { allowedOrigins: origin ? [origin] : [], allowDefaultHostedOrigin: true };
}

/** On-Prem trusts only its own Riparian server, never an upstream T3 Code host. */
export function onPremAuthReturnUrlOptions(
  serverUrl: string | null | undefined,
): ProviderAuthReturnUrlOptions {
  const origin = serverUrl ? normalizeRiparianServerUrl(serverUrl) : null;
  return { allowedOrigins: origin ? [origin] : [], allowDefaultHostedOrigin: false };
}

function isTrustedOrigin(origin: string, options: ProviderAuthReturnUrlOptions): boolean {
  if (options.allowDefaultHostedOrigin !== false && origin === DEFAULT_HOSTED_APP_URL) return true;
  return (options.allowedOrigins ?? []).some(
    (allowed) => !!allowed && normalizeSecureRelayUrl(allowed) === origin,
  );
}

export function providerAuthReturnUrl(
  value: string | undefined,
  options: ProviderAuthReturnUrlOptions = {},
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const desktop = DESKTOP_PROTOCOLS.includes(url.protocol) && url.host === "app";
    const web =
      ["http:", "https:"].includes(url.protocol) &&
      (isLoopbackHost(url.hostname) || isTrustedOrigin(url.origin, options));
    if (
      url.username ||
      url.password ||
      (!desktop && !web) ||
      (url.pathname !== "/welcome" &&
        url.pathname !== "/settings" &&
        !url.pathname.startsWith("/settings/"))
    )
      return undefined;
    for (const key of Array.from(url.searchParams.keys())) {
      if (
        url.pathname === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }
    if (url.pathname !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
