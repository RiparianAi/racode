import {
  connectLoopbackRedirectUri,
  CONNECT_OAUTH_SCOPES,
  DEFAULT_HOSTED_APP_URL,
} from "@t3tools/shared/connectAuth";
import { clerkFrontendApiUrlFromPublishableKey } from "@t3tools/shared/relayAuth";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import { isOnPremServer } from "../riparian/endpoints.ts";
import {
  isRiparianAuthMode,
  resolveRiparianCliAuthConfig,
  type RiparianCliAuthConfig,
} from "./riparianCliAuth.ts";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_HOSTED_APP_URL__: string | undefined;
declare const __T3CODE_BUILD_CHANNEL__: "nightly" | "latest" | undefined;
declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: string | undefined;

const CLOUD_CLI_OAUTH_LOOPBACK_PORT = 34338;
const CLOUD_CLI_OAUTH_SCOPES = CONNECT_OAUTH_SCOPES;

function validateRelayUrl(value: string) {
  const relayUrl = normalizeSecureRelayUrl(value);
  return relayUrl === null
    ? Effect.fail(
        new Config.ConfigError(
          new Schema.SchemaError(
            new SchemaIssue.InvalidValue({
              message: "Relay URL must be a secure absolute HTTPS origin.",
            }),
          ),
        ),
      )
    : Effect.succeed(relayUrl);
}

function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");
const buildTimeHostedAppUrl =
  typeof __T3CODE_BUILD_HOSTED_APP_URL__ === "undefined"
    ? ""
    : (normalizeHostedAppOrigin(__T3CODE_BUILD_HOSTED_APP_URL__) ?? "");
const buildTimeClerkPublishableKey = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);
const buildTimeClerkCliOAuthClientId = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__,
);
const buildTimeRelayClientTracing = {
  tracesUrl: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__,
  ),
  tracesDataset: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__,
  ),
  tracesToken: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__,
  ),
} as const;

export function resolveRelayClientTracingConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallback = buildTimeRelayClientTracing,
) {
  if (!isRelayTracingEnabled(env) || isOnPremServer(env)) {
    return null;
  }

  const tracesUrl = env.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim() || fallback.tracesUrl;
  const tracesDataset =
    env.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim() || fallback.tracesDataset;
  const tracesToken = env.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim() || fallback.tracesToken;
  const normalizedTracesUrl = normalizeSecureUrl(tracesUrl);
  return normalizedTracesUrl && tracesDataset && tracesToken
    ? { tracesUrl: normalizedTracesUrl, tracesDataset, tracesToken }
    : null;
}

function makeRelayUrlConfig(fallback = buildTimeRelayUrl) {
  const runtimeConfig = Config.NonEmptyString("T3CODE_RELAY_URL");
  return (fallback ? runtimeConfig.pipe(Config.withDefault(fallback)) : runtimeConfig).pipe(
    Config.mapEffect(validateRelayUrl),
  );
}

/** The On-Prem settings, read through Config so tests and service.env layering reach them. */
export const onPremEnvConfig = Config.all({
  RIPARIAN_EDITION: Config.String("RIPARIAN_EDITION").pipe(Config.option),
  RIPARIAN_AUTH_MODE: Config.String("RIPARIAN_AUTH_MODE").pipe(Config.option),
  RIPARIAN_AUTH_BASE_URL: Config.String("RIPARIAN_AUTH_BASE_URL").pipe(Config.option),
  T3CODE_SELF_HOSTED_RELAY: Config.String("T3CODE_SELF_HOSTED_RELAY").pipe(Config.option),
}).pipe(
  Config.map((values) =>
    Object.fromEntries(
      Object.entries(values).flatMap(([key, value]) =>
        value._tag === "Some" && value.value.trim() !== "" ? [[key, value.value.trim()]] : [],
      ),
    ),
  ),
);

/** The On-Prem settings `t3 connect` persists to service.env, as this process sees them. */
export const onPremServiceEnvConfig = Config.all({
  RIPARIAN_EDITION: Config.String("RIPARIAN_EDITION").pipe(Config.option),
  T3CODE_RELAY_URL: Config.String("T3CODE_RELAY_URL").pipe(Config.option),
  T3CODE_SELF_HOSTED_RELAY: Config.String("T3CODE_SELF_HOSTED_RELAY").pipe(Config.option),
  RIPARIAN_AUTH_MODE: Config.String("RIPARIAN_AUTH_MODE").pipe(Config.option),
  RIPARIAN_AUTH_BASE_URL: Config.String("RIPARIAN_AUTH_BASE_URL").pipe(Config.option),
  T3CODE_CONNECT_ENDPOINT_URL: Config.String("T3CODE_CONNECT_ENDPOINT_URL").pipe(Config.option),
}).pipe(
  Config.map((values): Record<string, string> =>
    Object.fromEntries(
      Object.entries(values).flatMap(([key, value]) =>
        value._tag === "Some" && value.value.trim() !== "" ? [[key, value.value.trim()]] : [],
      ),
    ),
  ),
);

/** Whether T3 Connect pairs with a self-hosted relay over a direct endpoint, never a managed tunnel. */
export const onPremConnectEnabled = onPremEnvConfig.pipe(
  Effect.map(isRiparianAuthMode),
  Effect.orElseSucceed(() => false),
);

// An On-Prem install never falls back to the build's Cloud relay.
export const relayUrlConfig = onPremEnvConfig.pipe(
  Config.flatMap((env) => makeRelayUrlConfig(isRiparianAuthMode(env) ? "" : buildTimeRelayUrl)),
);

const NIGHTLY_HOSTED_APP_URL = "https://nightly.app.t3.codes";

export function makeHostedAppUrlConfig(buildTimeFallback = buildTimeHostedAppUrl) {
  return makePublicValueConfig(
    "T3CODE_HOSTED_APP_URL",
    buildTimeFallback || DEFAULT_HOSTED_APP_URL,
  ).pipe(Config.mapEffect(validateHostedAppUrl));
}

export const hostedAppUrlConfig = makeHostedAppUrlConfig();

/**
 * Where agent sign-ins on the T3 Connect address are approved. A nightly build defaults to the
 * nightly hosted app, which ships the same approval page; app.t3.codes serves stable.
 */
export function makeAgentApprovalAppUrlConfig({
  buildTimeFallback = buildTimeHostedAppUrl,
  nightly = typeof __T3CODE_BUILD_CHANNEL__ !== "undefined" &&
    __T3CODE_BUILD_CHANNEL__ === "nightly",
}: {
  readonly buildTimeFallback?: string;
  readonly nightly?: boolean;
} = {}) {
  return makePublicValueConfig(
    "T3CODE_HOSTED_APP_URL",
    buildTimeFallback || (nightly ? NIGHTLY_HOSTED_APP_URL : DEFAULT_HOSTED_APP_URL),
  ).pipe(Config.mapEffect(validateHostedAppUrl));
}

export const agentApprovalAppUrlConfig = makeAgentApprovalAppUrlConfig();

function normalizeHostedAppOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    const isLoopbackHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (
      (url.protocol !== "https:" && !isLoopbackHttp) ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function validateHostedAppUrl(value: string) {
  const origin = normalizeHostedAppOrigin(value);
  return origin === null
    ? Effect.fail(
        new Config.ConfigError(
          new Schema.SchemaError(
            new SchemaIssue.InvalidValue({
              message: "Hosted app URL must be an absolute HTTPS origin (or HTTP loopback origin).",
            }),
          ),
        ),
      )
    : Effect.succeed(origin);
}

function makePublicValueConfig(name: string, fallback: string) {
  const runtimeConfig = Config.NonEmptyString(name);
  return (fallback ? runtimeConfig.pipe(Config.withDefault(fallback)) : runtimeConfig).pipe(
    Config.map((value) => value.trim()),
  );
}

export interface CloudCliOAuthConfig {
  readonly tokenEndpoint: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: typeof CLOUD_CLI_OAUTH_SCOPES;
}

export function makeCloudCliOAuthConfig({
  clerkPublishableKeyFallback = buildTimeClerkPublishableKey,
  clerkCliOAuthClientIdFallback = buildTimeClerkCliOAuthClientId,
}: {
  readonly clerkPublishableKeyFallback?: string;
  readonly clerkCliOAuthClientIdFallback?: string;
} = {}) {
  return Config.all({
    clerkPublishableKey: makePublicValueConfig(
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      clerkPublishableKeyFallback,
    ),
    clientId: makePublicValueConfig(
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      clerkCliOAuthClientIdFallback,
    ),
  }).pipe(
    Config.mapEffect(({ clerkPublishableKey, clientId }) =>
      Effect.try({
        try: () => clerkFrontendApiUrlFromPublishableKey(clerkPublishableKey),
        catch: (cause) =>
          new Config.ConfigError(
            new ConfigProvider.SourceError({
              message: "Failed to derive Clerk Frontend API URL from the publishable key.",
              cause,
            }),
          ),
      }).pipe(
        Effect.map(
          (clerkFrontendApiUrl) =>
            ({
              tokenEndpoint: `${clerkFrontendApiUrl}/oauth/token`,
              deviceAuthorizationEndpoint: `${clerkFrontendApiUrl}/oauth/device_authorization`,
              clientId,
              loopbackPort: CLOUD_CLI_OAUTH_LOOPBACK_PORT,
              redirectUri: connectLoopbackRedirectUri(CLOUD_CLI_OAUTH_LOOPBACK_PORT),
              scopes: CLOUD_CLI_OAUTH_SCOPES,
            }) satisfies CloudCliOAuthConfig,
        ),
      ),
    ),
  );
}

export const cloudCliOAuthConfig = makeCloudCliOAuthConfig();

export type CliOAuthConfig =
  | ({ readonly provider: "clerk" } & CloudCliOAuthConfig)
  | RiparianCliAuthConfig;

/**
 * The CLI's sign-in endpoints: Riparian's device sign-in in On-Prem mode,
 * which fails closed without a valid RIPARIAN_AUTH_BASE_URL, or Clerk.
 */
export function makeCliOAuthConfig(clerk = cloudCliOAuthConfig) {
  return onPremEnvConfig.pipe(
    Config.flatMap((env): Config.Config<CliOAuthConfig> => {
      if (!isRiparianAuthMode(env)) {
        return clerk.pipe(Config.map((config) => ({ provider: "clerk" as const, ...config })));
      }
      const resolved = resolveRiparianCliAuthConfig(env);
      return resolved.ok
        ? Config.succeed(resolved.config)
        : Config.fail(
            new Schema.SchemaError(new SchemaIssue.InvalidValue({ message: resolved.message })),
          );
    }),
  );
}

export const cliOAuthConfig = makeCliOAuthConfig();

export function resolveConnectEndpointUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  return normalizeConnectEndpointUrl(env.T3CODE_CONNECT_ENDPOINT_URL);
}

export function normalizeConnectEndpointUrl(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      !/^\/+$/u.test(url.pathname)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export const connectEndpointUrlRawConfig = Config.NonEmptyString(
  "T3CODE_CONNECT_ENDPOINT_URL",
).pipe(Config.withDefault(""));

export function computeHasCloudPublicConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const envRelayUrl = normalizeSecureRelayUrl(env.T3CODE_RELAY_URL ?? "");
  // On-Prem sign-in needs no Clerk keys; a missing relay URL fails when it's read.
  if (isRiparianAuthMode(env)) {
    return envRelayUrl !== null || !env.T3CODE_RELAY_URL?.trim();
  }
  const relayUrl = envRelayUrl ?? buildTimeRelayUrl;
  if (!relayUrl) {
    return false;
  }
  return Boolean(
    (env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() || buildTimeClerkPublishableKey) &&
    (env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || buildTimeClerkCliOAuthClientId),
  );
}

export const hasCloudPublicConfig = computeHasCloudPublicConfig();
