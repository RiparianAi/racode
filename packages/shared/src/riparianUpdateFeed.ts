import * as Schema from "effect/Schema";

import { RIPARIAN_DEFAULT_INSTALL_BASE_URL } from "./riparianBrand.ts";
import { normalizeRiparianServerUrl, type RiparianEdition } from "./riparianEdition.ts";

/** Where a Riparian server serves RA Code builds (V2 ADR-0102). */
export const RIPARIAN_T3CODE_RELEASES_PATH = "/releases/t3code";
export const STAGE_CLOUD_UPDATE_FEED_BASE_URL = `${RIPARIAN_DEFAULT_INSTALL_BASE_URL}${RIPARIAN_T3CODE_RELEASES_PATH}`;
export const PROD_CLOUD_UPDATE_FEED_BASE_URL = `https://app.riparian.ai${RIPARIAN_T3CODE_RELEASES_PATH}`;

/** A release folder on a Riparian feed. On-Prem serves only Stable, from the feed root. */
export type RiparianFeedChannel = "stable" | "nightly";

export class RiparianUpdateFeedError extends Schema.TaggedError<RiparianUpdateFeedError>()(
  "RiparianUpdateFeedError",
  { message: Schema.String },
) {}

const UPSTREAM_HOSTS = ["t3.codes", "pingdotgg.com", "registry.npmjs.org", "npmjs.org"];
const UPSTREAM_GITHUB_PATH_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["github.com", "/pingdotgg/"],
  ["api.github.com", "/repos/pingdotgg/"],
  ["raw.githubusercontent.com", "/pingdotgg/"],
  ["codeload.github.com", "/pingdotgg/"],
];

/** Whether a URL points at upstream T3 Code's hosts, its GitHub repo, or the npm registry. */
export function isUpstreamUpdateUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/u, "");
  if (UPSTREAM_HOSTS.some((upstream) => host === upstream || host.endsWith(`.${upstream}`))) {
    return true;
  }
  const path = url.pathname.toLowerCase();
  return UPSTREAM_GITHUB_PATH_PREFIXES.some(
    ([upstreamHost, prefix]) => host === upstreamHost && path.startsWith(prefix),
  );
}

const isLoopbackHost = (hostname: string) => {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/u, "$1");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
};

// Percent-encoded slashes, backslashes and dots let a server read a path differently from the URL
// parser, so feed URLs and requests carry none.
const ENCODED_SEPARATOR = /%(?:2f|5c|2e)/iu;

interface FeedUrlRules {
  readonly label: string;
  readonly allowQuery: boolean;
  /** HTTP is allowed for this host. HTTPS always is. */
  readonly allowHttp: (hostname: string) => boolean;
}

function parseFeedUrl(raw: string, rules: FeedUrlRules): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RiparianUpdateFeedError({ message: `${rules.label} is not a valid URL.` });
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && rules.allowHttp(url.hostname))) {
    throw new RiparianUpdateFeedError({
      message: `${rules.label} must use HTTPS${url.protocol === "http:" ? " for this host" : ""}.`,
    });
  }
  if (url.username || url.password) {
    throw new RiparianUpdateFeedError({ message: `${rules.label} must not contain credentials.` });
  }
  if (url.hash) {
    throw new RiparianUpdateFeedError({ message: `${rules.label} must not contain a fragment.` });
  }
  if (url.search && !rules.allowQuery) {
    throw new RiparianUpdateFeedError({
      message: `${rules.label} must not contain a query string.`,
    });
  }
  if (ENCODED_SEPARATOR.test(url.pathname) || url.pathname.includes("\\")) {
    throw new RiparianUpdateFeedError({ message: `${rules.label} has an encoded path separator.` });
  }
  if (isUpstreamUpdateUrl(url)) {
    throw new RiparianUpdateFeedError({
      message: `${rules.label} points at upstream T3 Code or npm, which RA Code never updates from.`,
    });
  }
  url.pathname = url.pathname.replace(/\/+$/u, "") || "/";
  return url;
}

const cloudRules = (label: string, allowQuery: boolean): FeedUrlRules => ({
  label,
  allowQuery,
  allowHttp: isLoopbackHost,
});

const lastPathSegment = (url: URL) => url.pathname.split("/").findLast(Boolean) ?? "";

/** `base`'s channel folder. A base that already ends in that channel is kept, and one that ends in
 * the other channel is refused, so an override never silently switches track. */
export function riparianChannelFeedUrl(base: string | URL, channel: RiparianFeedChannel): string {
  const url = new URL(base.toString());
  url.pathname = url.pathname.replace(/\/+$/u, "");
  const last = lastPathSegment(url);
  if (last === channel) return url.toString();
  if (last === "stable" || last === "nightly") {
    throw new RiparianUpdateFeedError({
      message: `The update feed ${url.origin}${url.pathname} serves the ${last} channel, not ${channel}.`,
    });
  }
  url.pathname = `${url.pathname}/${channel}`;
  return url.toString();
}

/** The On-Prem feed for a configured server, plus any override on the same origin. */
function resolveOnPremFeed(serverUrl: string | null | undefined, override?: string): URL | null {
  const server = serverUrl ? normalizeRiparianServerUrl(serverUrl) : null;
  if (!server) return null;
  if (!override?.trim()) return new URL(`${server}${RIPARIAN_T3CODE_RELEASES_PATH}`);
  const url = parseFeedUrl(override, {
    label: "The On-Prem update feed",
    allowQuery: false,
    allowHttp: () => new URL(server).protocol === "http:",
  });
  if (url.origin !== server) {
    throw new RiparianUpdateFeedError({
      message: `The On-Prem update feed ${url.origin} is not on the configured Riparian server ${server}.`,
    });
  }
  if (lastPathSegment(url) === "nightly") {
    throw new RiparianUpdateFeedError({
      message: "RA Code On-Prem updates only from the Stable channel.",
    });
  }
  return url;
}

function refuseUnsupportedChannel(
  edition: RiparianEdition,
  channel: string,
  allowNightly: boolean,
): asserts channel is RiparianFeedChannel {
  if (channel === "stable") return;
  if (channel === "nightly") {
    if (edition === "onprem") {
      throw new RiparianUpdateFeedError({
        message: "RA Code On-Prem updates only from the Stable channel.",
      });
    }
    if (!allowNightly) {
      throw new RiparianUpdateFeedError({
        message: "This RA Code build updates only from the Stable channel.",
      });
    }
    return;
  }
  throw new RiparianUpdateFeedError({ message: `RA Code has no ${channel} update channel.` });
}

export interface RiparianDesktopFeedInput {
  readonly edition: RiparianEdition;
  /** The desktop update track: `latest` is Stable. */
  readonly channel: "latest" | "nightly";
  readonly allowNightly: boolean;
  /** The configured On-Prem Riparian server. Ignored on Cloud. */
  readonly serverUrl?: string | null | undefined;
  /** The Cloud feed root baked into the build. Ignored on On-Prem. */
  readonly bakedFeedUrl?: string | undefined;
  /** A managed policy's feed. On-Prem accepts it only on the configured server's origin. */
  readonly policyFeedUrl?: string | undefined;
}

/**
 * The folder holding the desktop app's `latest*.yml` manifests, or `null` when On-Prem has no
 * configured server, so the app makes no update request at all.
 */
export function resolveRiparianDesktopFeedUrl(input: RiparianDesktopFeedInput): string | null {
  const channel: RiparianFeedChannel = input.channel === "nightly" ? "nightly" : "stable";
  refuseUnsupportedChannel(input.edition, channel, input.allowNightly);
  if (input.edition === "onprem") {
    return resolveOnPremFeed(input.serverUrl, input.policyFeedUrl)?.toString() ?? null;
  }
  const base = input.policyFeedUrl?.trim()
    ? parseFeedUrl(input.policyFeedUrl, cloudRules("The managed update feed", true))
    : parseFeedUrl(
        input.bakedFeedUrl?.trim() || STAGE_CLOUD_UPDATE_FEED_BASE_URL,
        cloudRules("The RA Code update feed", false),
      );
  return riparianChannelFeedUrl(base, channel);
}

export interface RiparianCliFeedInput {
  readonly edition: RiparianEdition;
  readonly channel: string;
  readonly allowNightly: boolean;
  /** Reads `T3CODE_RELEASE_BASE_URL`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The configured On-Prem Riparian server. Ignored on Cloud. */
  readonly serverUrl?: string | null | undefined;
  readonly bakedFeedUrl?: string | undefined;
  /** A managed policy's mirror, which may carry a query such as a signed token. */
  readonly mirrorFeedUrl?: string | undefined;
}

/**
 * The folder holding `SHA256SUMS`, its signature and the CLI archives for a channel. On-Prem
 * refuses to resolve anything without a configured Riparian server, whatever
 * `T3CODE_RELEASE_BASE_URL` says, so an inherited variable can't send it elsewhere.
 */
export function resolveRiparianCliFeedUrl(input: RiparianCliFeedInput): string {
  refuseUnsupportedChannel(input.edition, input.channel, input.allowNightly);
  const envBase = input.env.T3CODE_RELEASE_BASE_URL?.trim();
  if (input.edition === "onprem") {
    const feed = resolveOnPremFeed(input.serverUrl, input.mirrorFeedUrl?.trim() || envBase);
    if (!feed) {
      throw new RiparianUpdateFeedError({
        message:
          "RA Code On-Prem updates only from its Riparian server, and none is configured. Set RIPARIAN_SERVER_URL or sign in with `t3 connect` first.",
      });
    }
    return feed.toString();
  }
  const base = input.mirrorFeedUrl?.trim()
    ? parseFeedUrl(input.mirrorFeedUrl, cloudRules("The managed update mirror", true))
    : parseFeedUrl(
        envBase || input.bakedFeedUrl?.trim() || STAGE_CLOUD_UPDATE_FEED_BASE_URL,
        cloudRules(envBase ? "T3CODE_RELEASE_BASE_URL" : "The RA Code update feed", false),
      );
  return riparianChannelFeedUrl(base, input.channel);
}

/**
 * Whether a request, or a redirect target, stays inside the feed: the same origin, and a path at or
 * under the feed's folder (so `/releases/t3code-evil` is outside `/releases/t3code`).
 */
export function isAllowedUpdateFeedUrl(candidateUrl: string, feedUrl: string | null): boolean {
  if (!feedUrl) return false;
  let candidate: URL;
  let feed: URL;
  try {
    candidate = new URL(candidateUrl);
    feed = new URL(feedUrl);
  } catch {
    return false;
  }
  if (candidate.origin !== feed.origin || candidate.username || candidate.password) return false;
  if (ENCODED_SEPARATOR.test(candidate.pathname) || candidate.pathname.includes("\\")) return false;
  const feedPath = feed.pathname.replace(/\/+$/u, "");
  return candidate.pathname === feedPath || candidate.pathname.startsWith(`${feedPath}/`);
}
