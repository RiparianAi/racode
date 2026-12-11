// @effect-diagnostics nodeBuiltinImport:off - Reads service.env synchronously before the CLI's Effect runtime starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

import { SERVICE_ENV_FILE } from "./serviceProtocol.ts";

declare const __T3CODE_BUILD_RIPARIAN_AUTH_MODE__: string | undefined;
declare const __T3CODE_BUILD_RIPARIAN_AUTH_BASE_URL__: string | undefined;
declare const __T3CODE_BUILD_SELF_HOSTED_RELAY__: string | undefined;

/** The client ID Riparian's device sign-in records for `t3 connect`. */
export const RIPARIAN_CLI_CLIENT_ID = "t3-connect";

export type CliAuthProvider = "clerk" | "riparian";

type Environment = Readonly<Record<string, string | undefined>>;

/** The non-secret On-Prem settings `t3 connect` persists to service.env for the daemon and later shells. */
export const ON_PREM_CONNECT_ENV_KEYS = [
  "T3CODE_RELAY_URL",
  "T3CODE_SELF_HOSTED_RELAY",
  "RIPARIAN_AUTH_MODE",
  "RIPARIAN_AUTH_BASE_URL",
  "T3CODE_CONNECT_ENDPOINT_URL",
] as const;

const readDefine = (value: string | undefined): string =>
  typeof value === "string" ? value.trim() : "";

/** The On-Prem edition's build-time defaults; empty in Cloud builds. */
export const buildTimeOnPremDefaults: Readonly<Record<string, string>> = Object.fromEntries(
  (
    [
      [
        "RIPARIAN_AUTH_MODE",
        readDefine(
          typeof __T3CODE_BUILD_RIPARIAN_AUTH_MODE__ === "undefined"
            ? undefined
            : __T3CODE_BUILD_RIPARIAN_AUTH_MODE__,
        ),
      ],
      [
        "RIPARIAN_AUTH_BASE_URL",
        readDefine(
          typeof __T3CODE_BUILD_RIPARIAN_AUTH_BASE_URL__ === "undefined"
            ? undefined
            : __T3CODE_BUILD_RIPARIAN_AUTH_BASE_URL__,
        ),
      ],
      [
        "T3CODE_SELF_HOSTED_RELAY",
        readDefine(
          typeof __T3CODE_BUILD_SELF_HOSTED_RELAY__ === "undefined"
            ? undefined
            : __T3CODE_BUILD_SELF_HOSTED_RELAY__,
        ),
      ],
    ] as const
  ).filter(([, value]) => value !== ""),
);

const truthy = (value: string | undefined) => {
  const raw = value?.trim().toLowerCase();
  return raw === "1" || raw === "true";
};

/**
 * Whether `t3 connect` signs in with Riparian's device flow instead of Clerk:
 * RIPARIAN_AUTH_MODE=riparian, or a self-hosted relay with a Riparian auth URL,
 * from the environment or the On-Prem build.
 */
export function isRiparianAuthMode(
  env: Environment = process.env,
  defaults: Readonly<Record<string, string>> = buildTimeOnPremDefaults,
): boolean {
  const mode = (env.RIPARIAN_AUTH_MODE ?? defaults.RIPARIAN_AUTH_MODE)?.trim().toLowerCase();
  if (mode === "riparian") return true;
  if (mode !== undefined && mode !== "") return false;
  const selfHosted = truthy(env.T3CODE_SELF_HOSTED_RELAY ?? defaults.T3CODE_SELF_HOSTED_RELAY);
  const baseUrl = (env.RIPARIAN_AUTH_BASE_URL ?? defaults.RIPARIAN_AUTH_BASE_URL)?.trim();
  return selfHosted && Boolean(baseUrl);
}

/** Whether `t3 connect` pairs with a self-hosted relay, with no managed Cloudflare tunnel. */
export function isOnPremConnect(
  env: Environment = process.env,
  defaults: Readonly<Record<string, string>> = buildTimeOnPremDefaults,
): boolean {
  return (
    isRiparianAuthMode(env, defaults) ||
    truthy(env.T3CODE_SELF_HOSTED_RELAY ?? defaults.T3CODE_SELF_HOSTED_RELAY)
  );
}

/** A Riparian server origin: HTTPS, or HTTP on a private or loopback host, with no path. */
export function normalizeRiparianAuthBaseUrl(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  const normalized = normalizeSecureRelayUrl(raw);
  if (normalized === null) return null;
  try {
    const url = new URL(normalized);
    return url.pathname === "/" || url.pathname === "" ? url.origin : null;
  } catch {
    return null;
  }
}

export interface RiparianCliAuthConfig {
  readonly provider: "riparian";
  readonly authOrigin: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly logoutEndpoint: string;
  readonly clientId: string;
}

export function riparianCliAuthEndpoints(authOrigin: string): RiparianCliAuthConfig {
  return {
    provider: "riparian",
    authOrigin,
    deviceAuthorizationEndpoint: `${authOrigin}/api/v1/auth/device/start`,
    tokenEndpoint: `${authOrigin}/api/v1/auth/device/token`,
    logoutEndpoint: `${authOrigin}/api/v1/auth/logout`,
    clientId: RIPARIAN_CLI_CLIENT_ID,
  };
}

/**
 * The Riparian device sign-in endpoints, or why there are none. It never
 * falls back to Clerk: an On-Prem sign-in without a valid server URL fails.
 */
export function resolveRiparianCliAuthConfig(
  env: Environment = process.env,
  defaults: Readonly<Record<string, string>> = buildTimeOnPremDefaults,
):
  | { readonly ok: true; readonly config: RiparianCliAuthConfig }
  | { readonly ok: false; readonly message: string } {
  const raw = env.RIPARIAN_AUTH_BASE_URL ?? defaults.RIPARIAN_AUTH_BASE_URL;
  if (!raw?.trim()) {
    return {
      ok: false,
      message:
        "RIPARIAN_AUTH_BASE_URL is not set. Set it to your Riparian server's URL, such as https://riparian.example.com.",
    };
  }
  const authOrigin = normalizeRiparianAuthBaseUrl(raw);
  if (authOrigin === null) {
    return {
      ok: false,
      message:
        "RIPARIAN_AUTH_BASE_URL must be an HTTPS origin, or an HTTP origin on a private or loopback address, with no path.",
    };
  }
  return { ok: true, config: riparianCliAuthEndpoints(authOrigin) };
}

/** Whether a verification URI the server sent is on the Riparian server the CLI asked. */
export function isVerificationUriOnOrigin(uri: string | undefined, authOrigin: string): boolean {
  if (uri === undefined) return true;
  try {
    const url = new URL(uri);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === authOrigin;
  } catch {
    return false;
  }
}

/** The On-Prem settings in effect: the shell's, then service.env's, then the build's. */
export function effectiveOnPremEnv(
  shellEnv: Environment,
  serviceEnv: Environment,
  defaults: Readonly<Record<string, string>> = buildTimeOnPremDefaults,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ON_PREM_CONNECT_ENV_KEYS) {
    const value = shellEnv[key] ?? serviceEnv[key] ?? defaults[key];
    if (value !== undefined && value.trim() !== "") out[key] = value.trim();
  }
  return out;
}

/** service.env's entries under baseDir, parsed as the service launcher parses them. */
export function readServiceEnvSync(baseDir: string): Record<string, string | undefined> {
  try {
    return NodeUtil.parseEnv(NodeFS.readFileSync(NodePath.join(baseDir, SERVICE_ENV_FILE), "utf8"));
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return {};
    throw cause;
  }
}

/**
 * The On-Prem settings service.env holds under baseDir. `t3 connect` reads them
 * under the shell's own, so `status`, `unlink`, `logout` and a reconnect in a
 * fresh shell reach the same server the background service uses.
 */
export function readServiceEnvOnPremEntries(baseDir: string): Record<string, string> {
  const serviceEnv = readServiceEnvSync(baseDir);
  const out: Record<string, string> = {};
  for (const key of ON_PREM_CONNECT_ENV_KEYS) {
    const value = serviceEnv[key]?.trim();
    if (value) out[key] = value;
  }
  return out;
}
