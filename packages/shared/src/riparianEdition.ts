import { normalizeSecureRelayUrl } from "./relayUrl.ts";

export type RiparianEdition = "cloud" | "onprem";

type Environment = Readonly<Record<string, string | undefined>>;

/** Desktop hosts pass these to native and WSL servers so both resolve the same Riparian edition. */
export const RIPARIAN_BACKEND_ENV_NAMES = [
  "RIPARIAN_EDITION",
  "RIPARIAN_AUTH_MODE",
  "RIPARIAN_SERVER_URL",
  "RIPARIAN_AUTH_BASE_URL",
  "T3CODE_SELF_HOSTED_RELAY",
  "T3CODE_MODEL_MANIFEST_URL",
  // The update feed a backend's `t3 update` and runtime downloads read.
  "T3CODE_RELEASE_BASE_URL",
] as const;

const normalized = (value: string | undefined) => value?.trim().toLowerCase() ?? "";

export function isSelfHostedRelayEnabled(env: Environment): boolean {
  const raw = normalized(env.T3CODE_SELF_HOSTED_RELAY);
  return raw === "1" || raw === "true";
}

const namesRiparianAuthMode = (env: Environment) =>
  normalized(env.RIPARIAN_AUTH_MODE) === "riparian" ||
  normalized(env.VITE_RIPARIAN_AUTH_MODE) === "riparian";

const namesOnPremEdition = (env: Environment) =>
  normalized(env.RIPARIAN_EDITION) === "onprem" || namesRiparianAuthMode(env);

/** Parses an explicit edition name; anything other than `cloud` or `onprem` is an error. */
export function parseRiparianEdition(value: string): RiparianEdition {
  const edition = normalized(value);
  if (edition === "cloud" || edition === "onprem") return edition;
  throw new TypeError(`Unknown RA Code edition "${value.trim()}". Use "cloud" or "onprem".`);
}

/**
 * The edition a build bakes in. An explicit `RIPARIAN_EDITION` wins and must be valid; without it,
 * a Riparian auth mode selects On-Prem.
 */
export function resolveBuildRiparianEdition(env: Environment): RiparianEdition {
  const explicit = env.RIPARIAN_EDITION?.trim();
  if (explicit) return parseRiparianEdition(explicit);
  return namesRiparianAuthMode(env) ? "onprem" : "cloud";
}

/** An On-Prem build stays On-Prem whatever the runtime environment says. */
export function isRiparianOnPremEdition(env: Environment, buildEdition?: string): boolean {
  return buildEdition === "onprem" || namesOnPremEdition(env) || isSelfHostedRelayEnabled(env);
}

export const isUpstreamHost = (hostname: string) => {
  const host = hostname.toLowerCase().replace(/\.+$/u, "");
  return (
    host === "t3.codes" ||
    host.endsWith(".t3.codes") ||
    host === "t3.chat" ||
    host.endsWith(".t3.chat") ||
    host === "pingdotgg.com" ||
    host.endsWith(".pingdotgg.com")
  );
};

/**
 * Normalizes an On-Prem Riparian server or relay URL to its origin. HTTPS is allowed anywhere and
 * HTTP only on loopback or private-network hosts; credentials, paths, queries, fragments and
 * upstream T3 Code hosts are refused.
 */
export function normalizeRiparianServerUrl(raw: string): string | null {
  const origin = normalizeSecureRelayUrl(raw);
  if (!origin) return null;
  return isUpstreamHost(new URL(origin).hostname) ? null : origin;
}

/** Install mirrors can include a path, unlike the server and relay origins. */
export function riparianInstallBaseUrl(raw: string): string | null {
  const base = raw.trim().replace(/\/+$/u, "");
  const url = URL.parse(base);
  return url &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    normalizeRiparianServerUrl(url.origin)
    ? base
    : null;
}

export interface RiparianEditionIdentity {
  readonly edition: RiparianEdition;
  readonly authMode: "clerk" | "riparian";
  /** Installed product name, shared across update channels. */
  readonly baseName: string;
  readonly appId: string;
  readonly devAppId: string;
  /** Staged `package.json` name: the macOS Keychain "Safe Storage" item and the `.deb` package. */
  readonly packageName: string;
  readonly artifactPrefix: string;
  readonly userDataDirName: string;
  readonly devUserDataDirName: string;
  /** Default desktop home directory name under the user's home. */
  readonly homeDirName: string;
  /** Linux-side `T3CODE_HOME` directory name for WSL backends. */
  readonly wslHomeDirName: string;
  readonly scheme: string;
  readonly devScheme: string;
  /** Linux executable and CLI shim name. */
  readonly executableName: string;
  readonly linuxWmClass: string;
  readonly linuxDesktopEntryName: string;
  readonly devLinuxDesktopEntryName: string;
  readonly linuxMetainfoId: string;
  /** Earlier profile directory names whose data this edition imports; empty to import nothing. */
  readonly legacyProfileNames: readonly string[];
  readonly legacyUserDataDirName: string | null;
  readonly legacyDevUserDataDirName: string | null;
}

const CLOUD_IDENTITY: RiparianEditionIdentity = {
  edition: "cloud",
  authMode: "clerk",
  baseName: "RA Code",
  appId: "ai.riparian.racode",
  devAppId: "ai.riparian.racode.dev",
  packageName: "racode",
  artifactPrefix: "RA-Code",
  userDataDirName: "racode-v2",
  devUserDataDirName: "racode-dev",
  homeDirName: ".racode",
  wslHomeDirName: ".racode",
  scheme: "racode",
  devScheme: "racode-dev",
  executableName: "racode",
  linuxWmClass: "ai.riparian.RACode",
  linuxDesktopEntryName: "ai.riparian.RACode.desktop",
  devLinuxDesktopEntryName: "ai.riparian.RACode.Development.desktop",
  linuxMetainfoId: "ai.riparian.racode",
  legacyProfileNames: ["RA Code (Alpha)", "racode"],
  legacyUserDataDirName: "RA Code (Alpha)",
  legacyDevUserDataDirName: "RA Code (Dev)",
};

const ONPREM_IDENTITY: RiparianEditionIdentity = {
  edition: "onprem",
  authMode: "riparian",
  baseName: "RA Code On-Prem",
  appId: "ai.riparian.racode.onprem",
  devAppId: "ai.riparian.racode.onprem.dev",
  packageName: "racode-onprem",
  artifactPrefix: "RA-Code-On-Prem",
  userDataDirName: "racode-onprem-v2",
  devUserDataDirName: "racode-onprem-dev",
  homeDirName: ".racode-onprem",
  wslHomeDirName: ".racode-onprem",
  scheme: "racode-onprem",
  devScheme: "racode-onprem-dev",
  executableName: "racode-onprem",
  linuxWmClass: "ai.riparian.RACodeOnPrem",
  linuxDesktopEntryName: "ai.riparian.RACodeOnPrem.desktop",
  devLinuxDesktopEntryName: "ai.riparian.RACodeOnPrem.Development.desktop",
  linuxMetainfoId: "ai.riparian.racode.onprem",
  legacyProfileNames: [],
  legacyUserDataDirName: null,
  legacyDevUserDataDirName: null,
};

export function getRiparianEditionIdentity(edition: RiparianEdition): RiparianEditionIdentity {
  return edition === "onprem" ? ONPREM_IDENTITY : CLOUD_IDENTITY;
}

/** Default home directory name under the user's home (`.racode` for Cloud, `.racode-onprem` for On-Prem). */
export function defaultRiparianHomeDirName(env: Environment, buildEdition?: string): string {
  return getRiparianEditionIdentity(isRiparianOnPremEdition(env, buildEdition) ? "onprem" : "cloud")
    .homeDirName;
}

/** Every desktop deep-link scheme either edition registers, in production and development. */
export const RIPARIAN_DESKTOP_SCHEMES = [
  CLOUD_IDENTITY.scheme,
  CLOUD_IDENTITY.devScheme,
  ONPREM_IDENTITY.scheme,
  ONPREM_IDENTITY.devScheme,
] as const;

/** The deep-link scheme for an edition and channel. */
export const riparianDesktopScheme = (edition: RiparianEdition, isDevelopment: boolean) => {
  const identity = getRiparianEditionIdentity(edition);
  return isDevelopment ? identity.devScheme : identity.scheme;
};
