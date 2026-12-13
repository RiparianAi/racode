/**
 * Reads the `ra` CLI's logins the way `ra` does (`internal/cli/config.go` in RiparianAi/riparian),
 * using only Node built-ins, so the Git credential helper can share it without loading Effect.
 * Tokens stay in `ra`'s own `hosts.json` (mode 0600) or `RA_TOKEN`; RA Code never stores them.
 *
 * @module source-control-riparian/server/RiparianConfig
 */
// oxlint-disable effecttsgo/node-builtin-import -- Shared with the Git credential helper, which runs before Effect loads.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

type Environment = Readonly<Record<string, string | undefined>>;

/** Which Riparian servers this RA Code build may talk to. */
export interface RiparianEndpointPolicy {
  /** An On-Prem build or environment: only `serverBaseUrl`'s origin, and never Riparian Cloud. */
  readonly onPrem: boolean;
  /** `RIPARIAN_SERVER_URL` or `RIPARIAN_AUTH_BASE_URL`, when set. */
  readonly serverBaseUrl: string | null;
}

export interface RaHostConfig {
  readonly url: string;
  readonly mode: string;
  readonly tenant: string;
  readonly token: string;
  readonly allowHttp: boolean;
}

export interface RaConfig {
  readonly activeHost: string;
  readonly hosts: Readonly<Record<string, RaHostConfig>>;
}

/** What a token can do on the git server (ADR-0061): only API tokens are sent as git passwords. */
export type RiparianTokenKind = "api" | "session" | "other" | "none";

export function classifyToken(token: string): RiparianTokenKind {
  const value = token.trim();
  if (value === "") return "none";
  if (value.startsWith("rip_pat_") || value.startsWith("rip_run_")) return "api";
  if (value.startsWith("rip_ses_")) return "session";
  return "other";
}

const TOKEN_PATTERN = /\brip_[a-z]+_[A-Za-z0-9_\-.~+/=]+/gu;
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/giu;
const BEARER = /\b(bearer|basic)\s+[A-Za-z0-9_\-.~+/=]{8,}/giu;

/** Removes tokens and URL credentials from text before it reaches a log, error or the UI. */
export function redactSecrets(text: string): string {
  return text
    .replace(TOKEN_PATTERN, (token) => `${token.slice(0, token.indexOf("_", 4) + 1)}…`)
    .replace(URL_USERINFO, "$1")
    .replace(BEARER, "$1 …");
}

/** `os.UserConfigDir()` from Go, then `ra`'s `RA_CONFIG_DIR` override. */
export function raConfigPath(
  env: Environment,
  platform: NodeJS.Platform,
  homeDirectory: string = NodeOS.homedir(),
): string {
  const override = env.RA_CONFIG_DIR?.trim();
  if (override) return NodePath.join(override, "hosts.json");
  const join = platform === "win32" ? NodePath.win32.join : NodePath.posix.join;
  let base: string | undefined;
  if (platform === "win32") {
    base = env.APPDATA?.trim() || undefined;
  } else if (platform === "darwin") {
    base = homeDirectory ? join(homeDirectory, "Library", "Application Support") : undefined;
  } else {
    const xdg = env.XDG_CONFIG_HOME?.trim();
    base =
      xdg && NodePath.posix.isAbsolute(xdg)
        ? xdg
        : xdg
          ? undefined
          : homeDirectory
            ? join(homeDirectory, ".config")
            : undefined;
  }
  return join(base ?? join(homeDirectory, ".config"), "ra", "hosts.json");
}

const asString = (value: unknown) => (typeof value === "string" ? value : "");

export function parseRaConfig(raw: string): RaConfig | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof decoded !== "object" || decoded === null) return null;
  const record = decoded as Record<string, unknown>;
  const hosts: Record<string, RaHostConfig> = {};
  const rawHosts = record.hosts;
  if (typeof rawHosts === "object" && rawHosts !== null) {
    for (const [key, value] of Object.entries(rawHosts as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const host = value as Record<string, unknown>;
      hosts[key] = {
        url: asString(host.url),
        mode: asString(host.mode),
        tenant: asString(host.tenant),
        token: asString(host.token),
        allowHttp: host.allow_http === true,
      };
    }
  }
  return { activeHost: asString(record.active_host), hosts };
}

/** Null when `ra` has no logins, or its file cannot be read. */
export function readRaConfig(
  env: Environment,
  platform: NodeJS.Platform,
  homeDirectory?: string,
): RaConfig | null {
  try {
    return parseRaConfig(NodeFS.readFileSync(raConfigPath(env, platform, homeDirectory), "utf8"));
  } catch {
    return null;
  }
}

/** `server.IsLoopbackHost`: localhost, 127.0.0.0/8 or ::1, with or without a port. */
export function isLoopbackHost(host: string): boolean {
  let name = host.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/u.exec(name);
  if (bracketed) name = bracketed[1]!;
  else if (/^[^:]+:\d+$/u.test(name)) name = name.slice(0, name.lastIndexOf(":"));
  name = name.toLowerCase().replace(/\.$/u, "");
  if (name === "localhost") return true;
  if (NodeNet.isIPv4(name)) return name.startsWith("127.");
  if (NodeNet.isIPv6(name)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(name);
    return mapped ? mapped[1]!.startsWith("127.") : /^(?:0*:)*:?0*1$/u.test(name);
  }
  return false;
}

export interface NormalizedHost {
  /** `scheme://host[:port]`, lower case. */
  readonly baseUrl: string;
  /** `host[:port]`, lower case, as `hosts.json` keys it. */
  readonly key: string;
}

/** `NormalizeHostURL`: a bare host gets https, except on this machine. Null when invalid. */
export function normalizeHostUrl(raw: string): NormalizedHost | null {
  let value = raw.trim();
  if (value === "") return null;
  if (!value.includes("://")) {
    const hostPart = value.split("/", 1)[0]!;
    value = `${isLoopbackHost(hostPart) ? "http" : "https"}://${value}`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.host === "" || url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "" || value.includes("?") || value.includes("#")) {
    return null;
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  const key = url.host.toLowerCase();
  return { baseUrl: `${scheme}://${key}`, key };
}

/** `CheckTransport`: https always; http only on this machine, or when allowed. */
export function transportAllowed(baseUrl: string, allowHttp: boolean, env: Environment): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return isLoopbackHost(url.host) || allowHttp || env.RA_ALLOW_HTTP === "1";
}

/** The origin a policy pins On-Prem to, or null when it pins none. */
function policyOrigin(policy: RiparianEndpointPolicy): string | null {
  if (policy.serverBaseUrl === null) return null;
  return normalizeHostUrl(policy.serverBaseUrl)?.baseUrl ?? null;
}

/** Whether RA Code may send anything to `baseUrl` under `policy`. */
function originAllowed(baseUrl: string, policy: RiparianEndpointPolicy): boolean {
  if (!policy.onPrem) return true;
  const pinned = policyOrigin(policy);
  return pinned !== null && pinned === normalizeHostUrl(baseUrl)?.baseUrl;
}

export interface ResolvedRiparianHost {
  readonly baseUrl: string;
  readonly key: string;
  /** The tenant `ra` was told to use, if any; `ra auth login` without `--tenant` saves "". */
  readonly tenant: string;
  readonly token: string;
  readonly tokenKind: RiparianTokenKind;
  readonly allowHttp: boolean;
  /**
   * Whether `RA_TOKEN`/`RA_TENANT` apply to this host, as `ra` itself would apply them. When
   * false, the CLI wrapper clears them so they never reach a host they were not set for.
   */
  readonly envApplies: boolean;
}

export type RiparianHostResolution =
  | { readonly status: "ok"; readonly host: ResolvedRiparianHost }
  | {
      readonly status: "unconfigured";
      /** The server `ra` should sign in to, when one is known. */
      readonly suggestedHost: string | null;
    }
  | { readonly status: "insecure"; readonly baseUrl: string }
  | { readonly status: "no-server"; readonly reason: "on-prem-without-server-url" };

function candidateKeys(
  config: RaConfig | null,
  env: Environment,
  policy: RiparianEndpointPolicy,
): ReadonlyArray<NormalizedHost> {
  const candidates: NormalizedHost[] = [];
  const add = (raw: string | undefined) => {
    const normalized = raw ? normalizeHostUrl(raw) : null;
    if (normalized && !candidates.some((entry) => entry.key === normalized.key)) {
      candidates.push(normalized);
    }
  };
  if (policy.onPrem) {
    add(policy.serverBaseUrl ?? undefined);
    return candidates;
  }
  add(env.RA_HOST);
  add(policy.serverBaseUrl ?? undefined);
  const active = config?.activeHost ? config.hosts[config.activeHost] : undefined;
  add(active?.url || config?.activeHost);
  return candidates;
}

/**
 * The one Riparian server RA Code uses, chosen from `ra`'s logins without any network request.
 * On-Prem only ever picks the configured server; Cloud follows `RA_HOST`, the configured server,
 * then `ra`'s active host.
 */
export function resolveRiparianHost(
  config: RaConfig | null,
  env: Environment,
  policy: RiparianEndpointPolicy,
): RiparianHostResolution {
  if (policy.onPrem && policyOrigin(policy) === null) {
    return { status: "no-server", reason: "on-prem-without-server-url" };
  }
  const envHost = env.RA_HOST ? normalizeHostUrl(env.RA_HOST) : null;
  const activeKey = config?.activeHost ? config.activeHost.toLowerCase() : "";
  for (const candidate of candidateKeys(config, env, policy)) {
    if (!originAllowed(candidate.baseUrl, policy)) continue;
    const saved = config?.hosts[candidate.key];
    // `ra` applies RA_TOKEN/RA_TENANT to whichever host it resolves: RA_HOST's, else the active one.
    const envApplies =
      envHost !== null ? envHost.key === candidate.key : activeKey === candidate.key;
    const token = ((envApplies ? env.RA_TOKEN?.trim() : "") || saved?.token || "").trim();
    const tenant = ((envApplies ? env.RA_TENANT?.trim() : "") || saved?.tenant || "")
      .trim()
      .toLowerCase();
    if (token === "") continue;
    const allowHttp = saved?.allowHttp ?? false;
    if (!transportAllowed(candidate.baseUrl, allowHttp, env)) {
      return { status: "insecure", baseUrl: candidate.baseUrl };
    }
    return {
      status: "ok",
      host: {
        baseUrl: candidate.baseUrl,
        key: candidate.key,
        tenant,
        token,
        tokenKind: classifyToken(token),
        allowHttp,
        envApplies,
      },
    };
  }
  const suggested = policy.onPrem
    ? policyOrigin(policy)
    : (normalizeHostUrl(policy.serverBaseUrl ?? "")?.baseUrl ?? null);
  return { status: "unconfigured", suggestedHost: suggested };
}

/**
 * Every login `ra` holds an API token for that the Git credential helper may answer for, keyed
 * by origin. On-Prem keeps only the configured server.
 */
export function gitCredentialHosts(
  config: RaConfig | null,
  env: Environment,
  policy: RiparianEndpointPolicy,
): ReadonlyArray<ResolvedRiparianHost> {
  const hosts: ResolvedRiparianHost[] = [];
  const keys = new Set<string>();
  const resolved = resolveRiparianHost(config, env, policy);
  if (resolved.status === "ok") {
    hosts.push(resolved.host);
    keys.add(resolved.host.key);
  }
  for (const [key, saved] of Object.entries(config?.hosts ?? {})) {
    const normalized = normalizeHostUrl(saved.url || key);
    if (normalized === null || keys.has(normalized.key)) continue;
    if (!originAllowed(normalized.baseUrl, policy)) continue;
    if (!transportAllowed(normalized.baseUrl, saved.allowHttp, env)) continue;
    keys.add(normalized.key);
    hosts.push({
      baseUrl: normalized.baseUrl,
      key: normalized.key,
      tenant: saved.tenant.trim().toLowerCase(),
      token: saved.token.trim(),
      tokenKind: classifyToken(saved.token),
      allowHttp: saved.allowHttp,
      envApplies: false,
    });
  }
  return hosts.filter((host) => host.tokenKind === "api");
}

const REQUIRED_SCOPES = "actions:read,repo:write";

/** How to install `ra` for this edition: the On-Prem server serves its own builds. */
export function installHint(policy: RiparianEndpointPolicy): string {
  const origin = policy.onPrem ? policyOrigin(policy) : null;
  return policy.onPrem
    ? `Install the RiparianAi CLI (\`ra\`) from ${origin ?? "your Riparian server"}/releases/cli/, then sign in with \`ra auth login${origin ? ` --host ${origin}` : ""} --with-token\`.`
    : "Install the RiparianAi CLI (`ra`) from https://app.riparian.ai/releases/cli/, then sign in with `ra auth login --with-token`.";
}

/** How to sign in for this edition, naming the token scopes RA Code needs. */
export function signInHint(policy: RiparianEndpointPolicy, host: string | null): string {
  const target = host ?? (policy.onPrem ? policyOrigin(policy) : null);
  return `Create an API token with \`${REQUIRED_SCOPES}\` scopes, then run \`ra auth login${target ? ` --host ${target}` : ""} --with-token\` and paste it.`;
}

export const SESSION_TOKEN_HINT =
  "`ra` is signed in with a session token, which Riparian's git server does not accept. Sign in with an API token (`rip_pat_` or `rip_run_`) that has `repo:read` to clone and `repo:write` to push.";

export const ON_PREM_WITHOUT_SERVER_HINT =
  "This RA Code is On-Prem but has no Riparian server. Set RIPARIAN_SERVER_URL to your Riparian server's URL.";
