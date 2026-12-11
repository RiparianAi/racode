/**
 * Answers Git's credential `get` for a Riparian server with the API token `ra` holds for that
 * exact origin, and nothing else. It is read-only: `store` and `erase` do nothing, so a failed push
 * never deletes `ra`'s login, and Git's other helpers are cleared for the origin so none saves it.
 *
 * @module source-control-riparian/server/RiparianGitCredential
 */
import {
  gitCredentialHosts,
  normalizeHostUrl,
  readRaConfig,
  type RiparianEndpointPolicy,
} from "./RiparianConfig.ts";

type Environment = Readonly<Record<string, string | undefined>>;

/** The username Git sends; Riparian's git server reads only the password (ADR-0061). */
export const GIT_USERNAME = "riparian";

export interface GitCredentialRequest {
  readonly protocol: string;
  readonly host: string;
  readonly path: string | null;
}

// Git refuses these in credential values; a value carrying one is an injection attempt.
const UNSAFE_VALUE = /[\0\r\n]/u;

/** Null when the request is malformed or names no HTTP(S) host. */
export function parseGitCredentialRequest(text: string): GitCredentialRequest | null {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (line === "") break;
    const separator = line.indexOf("=");
    if (separator <= 0) return null;
    const value = line.slice(separator + 1);
    if (UNSAFE_VALUE.test(value)) return null;
    fields.set(line.slice(0, separator), value);
  }
  const protocol = fields.get("protocol")?.toLowerCase() ?? "";
  const host = fields.get("host")?.toLowerCase() ?? "";
  if ((protocol !== "https" && protocol !== "http") || host === "") return null;
  return { protocol, host, path: fields.get("path") ?? null };
}

export interface GitCredentialContext {
  readonly env: Environment;
  readonly platform: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly policy: RiparianEndpointPolicy;
}

/** The lines to print for `action`, or "" to let Git carry on without a credential. */
export function answerGitCredential(
  action: string,
  requestText: string,
  context: GitCredentialContext,
): string {
  if (action !== "get") return "";
  const request = parseGitCredentialRequest(requestText);
  if (request === null) return "";
  const origin = normalizeHostUrl(`${request.protocol}://${request.host}`)?.baseUrl;
  if (origin === undefined) return "";
  const host = gitCredentialHosts(
    readRaConfig(context.env, context.platform, context.homeDirectory),
    context.env,
    context.policy,
  ).find((candidate) => candidate.baseUrl === origin);
  if (host === undefined) return "";
  // A login told its tenant answers only for that tenant's repositories, `/<tenant>/<name>.git`.
  if (host.tenant !== "") {
    const tenant = request.path?.replace(/^\/+/u, "").split("/", 1)[0]?.toLowerCase();
    if (tenant !== host.tenant) return "";
  }
  if (UNSAFE_VALUE.test(host.token)) return "";
  return `username=${GIT_USERNAME}\npassword=${host.token}\n`;
}
