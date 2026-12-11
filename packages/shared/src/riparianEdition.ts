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
] as const;

const normalized = (value: string | undefined) => value?.trim().toLowerCase() ?? "";

export function isSelfHostedRelayEnabled(env: Environment): boolean {
  const raw = normalized(env.T3CODE_SELF_HOSTED_RELAY);
  return raw === "1" || raw === "true";
}

const namesOnPremEdition = (env: Environment) =>
  normalized(env.RIPARIAN_EDITION) === "onprem" ||
  normalized(env.RIPARIAN_AUTH_MODE) === "riparian" ||
  normalized(env.VITE_RIPARIAN_AUTH_MODE) === "riparian";

export function resolveBuildRiparianEdition(env: Environment): RiparianEdition {
  return namesOnPremEdition(env) ? "onprem" : "cloud";
}

/** An On-Prem build stays On-Prem whatever the runtime environment says. */
export function isRiparianOnPremEdition(env: Environment, buildEdition?: string): boolean {
  return buildEdition === "onprem" || namesOnPremEdition(env) || isSelfHostedRelayEnabled(env);
}
