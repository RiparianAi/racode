import { DEFAULT_RIPARIAN_CLOUD, RIPARIAN_CLOUD, parseKeySet } from "@t3tools/shared/riparianCloud";
import {
  cloudAuthReturnUrlOptions,
  onPremAuthReturnUrlOptions,
  type ProviderAuthReturnUrlOptions,
} from "@t3tools/shared/providerAuthReturnUrl";
import {
  isRiparianOnPremEdition,
  isUpstreamHost,
  resolveBuildRiparianEdition,
  riparianDesktopScheme,
} from "@t3tools/shared/riparianEdition";

declare const __T3CODE_BUILD_RIPARIAN_EDITION__: string | undefined;
declare const __T3CODE_BUILD_MODEL_MANIFEST_URL__: string | undefined;
declare const __T3CODE_BUILD_HOSTED_APP_URL__: string | undefined;
declare const __T3CODE_BUILD_RIPARIAN_AUTH_BASE_URL__: string | undefined;

type Environment = Readonly<Record<string, string | undefined>>;

export interface RiparianEndpointOptions {
  readonly buildEdition?: string;
  readonly buildModelManifestUrl?: string;
  readonly buildHostedAppUrl?: string;
  readonly buildAuthBaseUrl?: string;
}

const RIPARIAN_MODEL_MANIFEST_PATH = "/releases/t3code/models.json";
export const DEFAULT_CLOUD_MODEL_MANIFEST_URL = `${DEFAULT_RIPARIAN_CLOUD.installBaseUrl}${RIPARIAN_MODEL_MANIFEST_PATH}`;

const DISABLED_VALUES = new Set(["off", "none", "disabled"]);

const buildDefaults: Required<RiparianEndpointOptions> = {
  buildEdition:
    typeof __T3CODE_BUILD_RIPARIAN_EDITION__ === "undefined"
      ? ""
      : __T3CODE_BUILD_RIPARIAN_EDITION__,
  buildModelManifestUrl:
    typeof __T3CODE_BUILD_MODEL_MANIFEST_URL__ === "undefined"
      ? ""
      : __T3CODE_BUILD_MODEL_MANIFEST_URL__,
  buildHostedAppUrl:
    typeof __T3CODE_BUILD_HOSTED_APP_URL__ === "undefined" ? "" : __T3CODE_BUILD_HOSTED_APP_URL__,
  buildAuthBaseUrl:
    typeof __T3CODE_BUILD_RIPARIAN_AUTH_BASE_URL__ === "undefined"
      ? ""
      : __T3CODE_BUILD_RIPARIAN_AUTH_BASE_URL__,
};

/** The app-link scheme this server prints for pairing: the one its edition's desktop app registers. */
export const pairingAppLinkScheme = (
  env: Environment,
  options: RiparianEndpointOptions = buildDefaults,
) =>
  riparianDesktopScheme(
    isRiparianOnPremEdition(env, options.buildEdition) ? "onprem" : "cloud",
    false,
  );

/** Whether this server is On-Prem, from its build or its environment. */
export const isOnPremServer = (env: Environment) =>
  isRiparianOnPremEdition(env, buildDefaults.buildEdition);

const decodedPathname = (url: URL) => {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
};

const isUpstreamUrl = (url: URL) => {
  const hostname = url.hostname.toLowerCase().replace(/\.+$/u, "");
  return (
    isUpstreamHost(hostname) ||
    (hostname === "raw.githubusercontent.com" &&
      decodedPathname(url).toLowerCase().startsWith("/pingdotgg/"))
  );
};

function parseHttpUrl(raw: string | undefined): URL | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      isUpstreamUrl(url)
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

const withoutTrailingSlashes = (url: URL) => `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;

/** The Riparian server this install belongs to, from `RIPARIAN_SERVER_URL` or `RIPARIAN_AUTH_BASE_URL`. */
export function resolveRiparianServerBaseUrl(env: Environment): URL | null {
  const raw = env.RIPARIAN_SERVER_URL?.trim() || env.RIPARIAN_AUTH_BASE_URL?.trim();
  const url = parseHttpUrl(raw);
  if (url === null || url.hostname.toLowerCase() === "raw.githubusercontent.com") return null;
  return url;
}

const manifestUrlFor = (serverBase: URL) =>
  `${withoutTrailingSlashes(serverBase)}${RIPARIAN_MODEL_MANIFEST_PATH}`;

/** Build-time manifest URL baked into Cloud and Stage builds; On-Prem builds bake none. */
export function resolveBuildModelManifestUrl(env: Environment): string {
  if (resolveBuildRiparianEdition(env) === "onprem") return "";
  const explicit = parseHttpUrl(env.T3CODE_MODEL_MANIFEST_URL);
  if (explicit !== null) return explicit.toString();
  const serverBase = parseHttpUrl(
    env.RIPARIAN_SERVER_URL?.trim() ||
      env.RIPARIAN_AUTH_BASE_URL?.trim() ||
      env.VITE_RIPARIAN_INSTALL_BASE_URL?.trim(),
  );
  if (serverBase) return manifestUrlFor(serverBase);
  if (env.T3CODE_MODEL_MANIFEST_URL?.trim()) return "";
  return `${RIPARIAN_CLOUD[parseKeySet(env.RIPARIAN_KEY_SET)].installBaseUrl}${RIPARIAN_MODEL_MANIFEST_PATH}`;
}

/**
 * Where to fetch the model list, or `null` to use only the bundled manifest. On-Prem never
 * leaves its own Riparian server.
 */
export function resolveModelManifestUrl(
  env: Environment,
  options: RiparianEndpointOptions = {},
): string | null {
  const { buildEdition, buildModelManifestUrl } = { ...buildDefaults, ...options };
  const onPrem = isRiparianOnPremEdition(env, buildEdition);
  const serverBase = resolveRiparianServerBaseUrl(env);

  const override = env.T3CODE_MODEL_MANIFEST_URL?.trim();
  if (override) {
    if (DISABLED_VALUES.has(override.toLowerCase())) return null;
    const url = parseHttpUrl(override);
    if (url === null) return null;
    if (onPrem && (serverBase === null || url.origin !== serverBase.origin)) return null;
    return url.toString();
  }
  if (serverBase !== null) return manifestUrlFor(serverBase);
  if (onPrem) return null;
  const baked = parseHttpUrl(buildModelManifestUrl);
  return (
    baked?.toString() ??
    (env.RIPARIAN_KEY_SET === "prod"
      ? `${RIPARIAN_CLOUD.prod.installBaseUrl}${RIPARIAN_MODEL_MANIFEST_PATH}`
      : DEFAULT_CLOUD_MODEL_MANIFEST_URL)
  );
}

/** Web origins this server returns provider sign-ins to, from its own configuration only. */
export function resolveProviderAuthReturnUrlOptions(
  env: Environment,
  options: RiparianEndpointOptions = {},
): ProviderAuthReturnUrlOptions {
  const { buildEdition, buildHostedAppUrl, buildAuthBaseUrl } = { ...buildDefaults, ...options };
  return isRiparianOnPremEdition(env, buildEdition)
    ? onPremAuthReturnUrlOptions(
        env.RIPARIAN_SERVER_URL?.trim() || env.RIPARIAN_AUTH_BASE_URL?.trim() || buildAuthBaseUrl,
      )
    : cloudAuthReturnUrlOptions(env.T3CODE_HOSTED_APP_URL?.trim() || buildHostedAppUrl);
}

/** The telemetry ingest host if it is allowed for this edition; upstream T3 ingest never is. */
export function resolveTelemetryIngestHost(
  rawHost: string,
  env: Environment,
  options: Pick<RiparianEndpointOptions, "buildEdition"> = {},
): string | null {
  const url = parseHttpUrl(rawHost);
  if (url === null) return null;
  const buildEdition = options.buildEdition ?? buildDefaults.buildEdition;
  if (isRiparianOnPremEdition(env, buildEdition)) {
    const serverBase = resolveRiparianServerBaseUrl(env);
    if (serverBase === null || url.origin !== serverBase.origin) return null;
  }
  return withoutTrailingSlashes(url);
}
