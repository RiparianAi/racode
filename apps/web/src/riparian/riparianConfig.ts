import { desktopDownloadPage } from "@t3tools/shared/cliRelease";
import {
  cloudAuthReturnUrlOptions,
  onPremAuthReturnUrlOptions,
  type ProviderAuthReturnUrlOptions,
} from "@t3tools/shared/providerAuthReturnUrl";
import { RIPARIAN_DEFAULT_INSTALL_BASE_URL } from "@t3tools/shared/riparianBrand";
import {
  normalizeRiparianServerUrl,
  riparianDesktopScheme,
  riparianInstallBaseUrl,
  type RiparianEdition,
} from "@t3tools/shared/riparianEdition";

import { desktopRiparianEdition, isRiparianOnPremEdition } from "./edition";

declare const __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__: string | undefined;

export type RiparianAuthMode = "clerk" | "riparian";

export interface RiparianRuntimeConfig {
  readonly authMode: RiparianAuthMode;
  readonly authBaseUrl: string;
  readonly relayUrl: string;
  readonly installBaseUrl?: string | undefined;
  readonly desktopDownloadUrl?: string | undefined;
}

export const RIPARIAN_CONFIG_STORAGE_KEY = "riparian:config";

declare global {
  interface Window {
    __RIPARIAN_CONFIG__?: Partial<RiparianRuntimeConfig> | undefined;
  }
}

function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/u, "");
}

function parseAuthMode(value: unknown): RiparianAuthMode | null {
  const normalized = normalizeString(value).toLowerCase();
  if (normalized === "riparian") return "riparian";
  if (normalized === "clerk" || normalized === "cloud") return "clerk";
  return null;
}

function readWindowConfig(): Partial<RiparianRuntimeConfig> | null {
  if (typeof window === "undefined") return null;
  const raw = window.__RIPARIAN_CONFIG__;
  return raw && typeof raw === "object" ? raw : null;
}

function readStoredConfig(): Partial<RiparianRuntimeConfig> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage?.getItem(RIPARIAN_CONFIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<RiparianRuntimeConfig>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The On-Prem desktop app's server config is authoritative: a cleared server stays cleared rather
 * than falling back to a stale stored or built-in value. `null` when the desktop host has none.
 */
function readDesktopServerConfig(): RiparianRuntimeConfig | null {
  if (typeof window === "undefined" || desktopRiparianEdition() !== "onprem") return null;
  const getConfig = window.desktopBridge?.getRiparianServerConfig;
  if (!getConfig) return null;
  const config = getConfig();
  return {
    authMode: "riparian",
    authBaseUrl: stripTrailingSlashes(config?.serverUrl ?? ""),
    relayUrl: stripTrailingSlashes(config?.relayUrl ?? ""),
  };
}

export function resolveRiparianConfig(): RiparianRuntimeConfig {
  const desktopConfig = readDesktopServerConfig();
  if (desktopConfig) return desktopConfig;
  const windowConfig = readWindowConfig();
  const storedConfig = readStoredConfig();
  const env = import.meta.env as Record<string, string | undefined>;

  // On-Prem always signs in to Riparian and the Cloud desktop app always uses Clerk; only a
  // Cloud web build follows runtime config, such as the t3code-web container's /config.js.
  const authMode: RiparianAuthMode = isRiparianOnPremEdition()
    ? "riparian"
    : desktopRiparianEdition() === "cloud"
      ? "clerk"
      : (parseAuthMode(windowConfig?.authMode) ??
        parseAuthMode(storedConfig?.authMode) ??
        parseAuthMode(env.VITE_RIPARIAN_AUTH_MODE) ??
        "clerk");

  const authBaseUrl = stripTrailingSlashes(
    normalizeString(windowConfig?.authBaseUrl) ||
      normalizeString(storedConfig?.authBaseUrl) ||
      normalizeString(env.VITE_RIPARIAN_AUTH_BASE_URL),
  );

  const relayUrl = stripTrailingSlashes(
    normalizeString(windowConfig?.relayUrl) ||
      normalizeString(storedConfig?.relayUrl) ||
      (authMode === "clerk" ? normalizeString(env.VITE_T3CODE_RELAY_URL) : ""),
  );

  return {
    authMode,
    authBaseUrl,
    relayUrl,
  };
}

export function isRiparianOnPremMode(): boolean {
  return resolveRiparianConfig().authMode === "riparian";
}

/** The desktop app this page's deep links open; a Cloud web build can serve On-Prem at runtime. */
export function resolveRiparianDesktopEdition(): RiparianEdition {
  return isRiparianOnPremMode() ? "onprem" : "cloud";
}

export function resolveRiparianDesktopScheme(): string {
  return riparianDesktopScheme(resolveRiparianDesktopEdition(), false);
}

/**
 * Web origins provider sign-in may return to. On-Prem trusts only its configured server; an empty
 * server means this page's own origin on the web, but no server at all in the desktop app.
 */
export function resolveProviderAuthReturnUrlOptions(): ProviderAuthReturnUrlOptions {
  const { authMode, authBaseUrl } = resolveRiparianConfig();
  if (authMode !== "riparian") {
    return cloudAuthReturnUrlOptions(import.meta.env.VITE_HOSTED_APP_URL?.trim());
  }
  const sameOriginWeb =
    authBaseUrl === "" && typeof window !== "undefined" && window.desktopBridge === undefined;
  return onPremAuthReturnUrlOptions(sameOriginWeb ? window.location.origin : authBaseUrl);
}

/** Where the user puts this machine's LAN or VPN address; T3 Code listens on port 3773. */
const ON_PREM_ENDPOINT_PLACEHOLDER = "http://<this-machine-ip>:3773";

export interface RiparianInstallCommands {
  readonly unixInstall: string;
  readonly windowsInstall: string;
  readonly command: string;
}

function resolveInstallBaseUrl(cfg: RiparianRuntimeConfig): string {
  const windowConfig = readWindowConfig();
  const storedConfig = readStoredConfig();
  const env = import.meta.env as Record<string, string | undefined>;
  const explicit = stripTrailingSlashes(
    normalizeString(windowConfig?.installBaseUrl) ||
      normalizeString(storedConfig?.installBaseUrl) ||
      (cfg.authMode === "clerk" ? normalizeString(env.VITE_RIPARIAN_INSTALL_BASE_URL) : ""),
  );
  const mirror = riparianInstallBaseUrl(explicit);
  if (cfg.authMode === "riparian") {
    const server = normalizeRiparianServerUrl(cfg.authBaseUrl);
    return server && mirror && new URL(mirror).origin === server ? mirror : (server ?? "");
  }
  return mirror ?? "";
}

export function resolveRiparianInstallCommands(
  baseCommand: string,
): RiparianInstallCommands | null {
  const cfg = resolveRiparianConfig();
  const installBaseUrl =
    resolveInstallBaseUrl(cfg) ||
    (cfg.authMode === "clerk" ? RIPARIAN_DEFAULT_INSTALL_BASE_URL : "");

  let command = baseCommand.trim().replace(/^t3(?=\s|$)/u, "racode");
  if (
    !installBaseUrl ||
    (cfg.authMode === "riparian" &&
      command === "racode connect" &&
      !normalizeRiparianServerUrl(cfg.relayUrl))
  )
    return null;
  if (command === "racode connect" && cfg.relayUrl) {
    if (cfg.authMode === "riparian") {
      // Signs in to this Riparian server and pairs over a LAN/VPN address other devices can reach.
      command = [
        "RIPARIAN_AUTH_MODE=riparian",
        ...(cfg.authBaseUrl ? [`RIPARIAN_AUTH_BASE_URL=${cfg.authBaseUrl}`] : []),
        `T3CODE_RELAY_URL=${cfg.relayUrl}`,
        "T3CODE_SELF_HOSTED_RELAY=1",
        `T3CODE_CONNECT_ENDPOINT_URL=${ON_PREM_ENDPOINT_PLACEHOLDER}`,
        "racode up --connect --lan",
      ].join(" ");
    } else if (normalizeRiparianServerUrl(cfg.relayUrl)) {
      command = `T3CODE_RELAY_URL=${cfg.relayUrl} racode connect`;
    }
  }

  return {
    unixInstall: `curl -fsSL ${installBaseUrl}/releases/racode/install.sh | sh`,
    windowsInstall: `irm ${installBaseUrl}/releases/racode/install.ps1 | iex`,
    command,
  };
}

export function resolveRiparianDesktopDownloadUrl(): string | undefined {
  const cfg = resolveRiparianConfig();
  const installBaseUrl =
    resolveInstallBaseUrl(cfg) ||
    (cfg.authMode === "clerk" ? RIPARIAN_DEFAULT_INSTALL_BASE_URL : "");
  if (cfg.authMode === "riparian") return installBaseUrl ? `${installBaseUrl}/` : undefined;
  const explicit =
    normalizeString(readWindowConfig()?.desktopDownloadUrl) ||
    normalizeString(readStoredConfig()?.desktopDownloadUrl) ||
    normalizeString(import.meta.env.VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL);
  return validDownloadPage(explicit) ?? validDownloadPage(`${installBaseUrl}/`) ?? undefined;
}

/** A download page that is HTTPS, or HTTP on a private network, and not upstream's. */
function validDownloadPage(value: string): string | null {
  const url = URL.parse(value);
  return url && !url.username && !url.password && normalizeRiparianServerUrl(url.origin) !== null
    ? value
    : null;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The site behind Cloud's baked update feed, matching the desktop menu. Never read on On-Prem. */
function cloudUpdateFeedSite(): string | null {
  const feed = URL.parse(
    typeof __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__ === "undefined"
      ? ""
      : __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__,
  );
  return feed?.protocol === "https:" &&
    !feed.username &&
    !feed.password &&
    !LOOPBACK_HOSTNAMES.has(feed.hostname)
    ? validDownloadPage(`${feed.origin}/`)
    : null;
}

/**
 * Where a desktop build that can't install updates sends people, or `null` when On-Prem has no
 * server to download from. On-Prem never falls back to a Cloud or GitHub page, so it ignores
 * build-time URLs. Reads the desktop bridge synchronously: call it only while showing an offer.
 */
export function resolveRiparianManualUpdateDownloadUrl(
  channel: "latest" | "nightly",
): string | null {
  if (desktopRiparianEdition() === "onprem") {
    const serverUrl = readDesktopServerConfig()?.authBaseUrl;
    return serverUrl ? validDownloadPage(`${serverUrl}/`) : null;
  }

  const cfg = resolveRiparianConfig();
  const configured =
    normalizeString(readWindowConfig()?.desktopDownloadUrl) ||
    normalizeString(readStoredConfig()?.desktopDownloadUrl);
  if (cfg.authMode === "riparian") {
    return validDownloadPage(configured) ?? validDownloadPage(`${cfg.authBaseUrl}/`);
  }
  const env = import.meta.env as Record<string, string | undefined>;
  return (
    validDownloadPage(configured || normalizeString(env.VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL)) ??
    validDownloadPage(`${resolveInstallBaseUrl(cfg)}/`) ??
    cloudUpdateFeedSite() ??
    desktopDownloadPage(channel)
  );
}
