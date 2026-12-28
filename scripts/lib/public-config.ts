// oxlint-disable effecttsgo/node-builtin-import -- Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { RIPARIAN_CLOUD, parseKeySet } from "@t3tools/shared/riparianCloud";
import {
  isRiparianOnPremEdition,
  normalizeRiparianServerUrl,
  getRiparianEditionIdentity,
  resolveBuildRiparianEdition,
  type RiparianEdition,
} from "@t3tools/shared/riparianEdition";

export interface T3CodePublicConfig {
  readonly clerkPublishableKey: string | undefined;
  readonly clerkJwtTemplate: string | undefined;
  readonly clerkCliOAuthClientId: string | undefined;
  readonly relayUrl: string | undefined;
  readonly hostedAppUrl: string | undefined;
  readonly mobileOtlpTracesUrl: string | undefined;
  readonly mobileOtlpTracesDataset: string | undefined;
  readonly mobileOtlpTracesToken: string | undefined;
  readonly relayClientOtlpTracesUrl: string | undefined;
  readonly relayClientOtlpTracesDataset: string | undefined;
  readonly relayClientOtlpTracesToken: string | undefined;
  readonly riparianAuthBaseUrl: string | undefined;
  readonly selfHostedRelay: string | undefined;
}

/**
 * Cloud-only build values an On-Prem edition build must
 * never embed, so it can't fall back to Clerk or the Stage relay.
 */
export const CLOUD_ONLY_BUILD_KEYS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "VITE_CLERK_PUBLISHABLE_KEY",
  "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "VITE_CLERK_JWT_TEMPLATE",
  "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
  "VITE_T3CODE_RELAY_URL",
] as const;

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

/** Cloud-only build inputs (Clerk, the hosted app, the Cloud relay and its tracing) On-Prem drops. */
const CLOUD_ONLY_ENV_NAME =
  /^(?:(?:T3CODE|VITE|EXPO_PUBLIC)_CLERK_|(?:T3CODE|VITE)_HOSTED_APP_URL$|(?:T3CODE|VITE)_(?:T3CODE_)?RELAY_URL$|VITE_RIPARIAN_(?:INSTALL_BASE_URL|DESKTOP_DOWNLOAD_URL)$|(?:EXPO_PUBLIC|T3CODE_MOBILE)_OTLP_|VITE_RELAY_OTLP_TRACES_|T3CODE_RELAY_CLIENT_OTLP_TRACES_)/u;

/**
 * Root env files and the process environment for a build. The result always names the edition in
 * `RIPARIAN_EDITION`; an On-Prem build gets Riparian auth and no Cloud-only values.
 */
export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
  edition,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
  readonly edition?: RiparianEdition;
} = {}): Record<string, string | undefined> {
  const env = loadMergedRepoEnv(baseEnv, repoRoot, edition);
  const resolvedEdition = edition ?? resolveBuildRiparianEdition(env);
  if (resolvedEdition === "cloud" && !isRiparianOnPremEdition(env)) {
    const defaults = RIPARIAN_CLOUD[parseKeySet(env.RIPARIAN_KEY_SET)];
    const relay = normalizeRiparianServerUrl(env.T3CODE_RELAY_URL?.trim() || defaults.relayUrl);
    const hosted = normalizeRiparianServerUrl(
      env.T3CODE_HOSTED_APP_URL?.trim() || defaults.hostedAppUrl,
    );
    if (!relay || !hosted) {
      throw new Error("RA Connect needs valid, non-upstream relay and hosted app origins.");
    }
    return {
      ...env,
      RIPARIAN_EDITION: "cloud",
      T3CODE_RELAY_URL: relay,
      VITE_T3CODE_RELAY_URL: relay,
      T3CODE_HOSTED_APP_URL: hosted,
      VITE_HOSTED_APP_URL: hosted,
    };
  }
  const authMode = getRiparianEditionIdentity("onprem").authMode;
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !CLOUD_ONLY_ENV_NAME.test(name))),
    RIPARIAN_EDITION: "onprem",
    RIPARIAN_AUTH_MODE: authMode,
    VITE_RIPARIAN_AUTH_MODE: authMode,
  };
}

function loadMergedRepoEnv(
  baseEnv: Environment,
  repoRoot: string,
  editionOverride: RiparianEdition | undefined,
): Record<string, string | undefined> {
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  const config = resolvePublicConfig(baseEnv, localEnv, rootEnv);
  const merged = mergePublicConfig(rootEnv, localEnv, baseEnv, config);
  const sources = [baseEnv, localEnv, rootEnv];
  const edition =
    editionOverride ??
    resolveBuildRiparianEdition({
      RIPARIAN_EDITION: firstNonEmpty(sources, "RIPARIAN_EDITION"),
      RIPARIAN_AUTH_MODE: firstNonEmpty(sources, "RIPARIAN_AUTH_MODE"),
      VITE_RIPARIAN_AUTH_MODE: firstNonEmpty(sources, "VITE_RIPARIAN_AUTH_MODE"),
    });
  if (edition !== "onprem") return merged;
  for (const key of CLOUD_ONLY_BUILD_KEYS) delete merged[key];
  return {
    ...merged,
    RIPARIAN_AUTH_MODE: "riparian",
    T3CODE_SELF_HOSTED_RELAY: config.selfHostedRelay ?? "1",
    ...(config.riparianAuthBaseUrl ? { RIPARIAN_AUTH_BASE_URL: config.riparianAuthBaseUrl } : {}),
  };
}

function mergePublicConfig(
  rootEnv: Environment,
  localEnv: Environment,
  baseEnv: Environment,
  config: T3CodePublicConfig,
): Record<string, string | undefined> {
  return {
    ...rootEnv,
    ...localEnv,
    ...baseEnv,
    ...(config.clerkPublishableKey
      ? {
          T3CODE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          VITE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
        }
      : {}),
    ...(config.clerkJwtTemplate
      ? {
          T3CODE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          VITE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          EXPO_PUBLIC_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
        }
      : {}),
    ...(config.clerkCliOAuthClientId
      ? {
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
          VITE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
        }
      : {}),
    ...(config.relayUrl
      ? {
          T3CODE_RELAY_URL: config.relayUrl,
          VITE_T3CODE_RELAY_URL: config.relayUrl,
        }
      : {}),
    ...(config.hostedAppUrl
      ? {
          T3CODE_HOSTED_APP_URL: config.hostedAppUrl,
          VITE_HOSTED_APP_URL: config.hostedAppUrl,
        }
      : {}),
    ...(config.mobileOtlpTracesUrl
      ? {
          T3CODE_MOBILE_OTLP_TRACES_URL: config.mobileOtlpTracesUrl,
          EXPO_PUBLIC_OTLP_TRACES_URL: config.mobileOtlpTracesUrl,
        }
      : {}),
    ...(config.mobileOtlpTracesDataset
      ? {
          T3CODE_MOBILE_OTLP_TRACES_DATASET: config.mobileOtlpTracesDataset,
          EXPO_PUBLIC_OTLP_TRACES_DATASET: config.mobileOtlpTracesDataset,
        }
      : {}),
    ...(config.mobileOtlpTracesToken
      ? {
          T3CODE_MOBILE_OTLP_TRACES_TOKEN: config.mobileOtlpTracesToken,
          EXPO_PUBLIC_OTLP_TRACES_TOKEN: config.mobileOtlpTracesToken,
        }
      : {}),
    ...(config.relayClientOtlpTracesUrl
      ? {
          T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: config.relayClientOtlpTracesUrl,
          VITE_RELAY_OTLP_TRACES_URL: config.relayClientOtlpTracesUrl,
        }
      : {}),
    ...(config.relayClientOtlpTracesDataset
      ? {
          T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: config.relayClientOtlpTracesDataset,
          VITE_RELAY_OTLP_TRACES_DATASET: config.relayClientOtlpTracesDataset,
        }
      : {}),
    ...(config.relayClientOtlpTracesToken
      ? {
          T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: config.relayClientOtlpTracesToken,
          VITE_RELAY_OTLP_TRACES_TOKEN: config.relayClientOtlpTracesToken,
        }
      : {}),
  };
}

function resolvePublicConfig(...sources: readonly Environment[]): T3CodePublicConfig {
  return {
    clerkPublishableKey: firstNonEmpty(
      sources,
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      "VITE_CLERK_PUBLISHABLE_KEY",
      "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    ),
    clerkJwtTemplate: firstNonEmpty(
      sources,
      "T3CODE_CLERK_JWT_TEMPLATE",
      "VITE_CLERK_JWT_TEMPLATE",
      "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
    ),
    clerkCliOAuthClientId: firstNonEmpty(
      sources,
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
    ),
    relayUrl: firstNonEmpty(sources, "T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL"),
    hostedAppUrl: firstNonEmpty(sources, "T3CODE_HOSTED_APP_URL", "VITE_HOSTED_APP_URL"),
    mobileOtlpTracesUrl: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_URL",
      "EXPO_PUBLIC_OTLP_TRACES_URL",
    ),
    mobileOtlpTracesDataset: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_DATASET",
      "EXPO_PUBLIC_OTLP_TRACES_DATASET",
    ),
    mobileOtlpTracesToken: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_TOKEN",
      "EXPO_PUBLIC_OTLP_TRACES_TOKEN",
    ),
    relayClientOtlpTracesUrl: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
      "VITE_RELAY_OTLP_TRACES_URL",
    ),
    relayClientOtlpTracesDataset: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
      "VITE_RELAY_OTLP_TRACES_DATASET",
    ),
    relayClientOtlpTracesToken: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
      "VITE_RELAY_OTLP_TRACES_TOKEN",
    ),
    riparianAuthBaseUrl: firstNonEmpty(sources, "RIPARIAN_AUTH_BASE_URL"),
    selfHostedRelay: firstNonEmpty(sources, "T3CODE_SELF_HOSTED_RELAY"),
  };
}

function firstNonEmpty(sources: readonly Environment[], ...names: readonly string[]) {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
