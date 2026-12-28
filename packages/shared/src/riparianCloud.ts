export const RIPARIAN_CLOUD = {
  stage: {
    hostedAppUrl: "https://code.riparianai.dev",
    relayUrl: "https://relay.riparianai.dev",
    installBaseUrl: "https://app.riparianai.dev",
  },
  prod: {
    hostedAppUrl: "https://code.riparian.ai",
    relayUrl: "https://relay.riparian.ai",
    installBaseUrl: "https://app.riparian.ai",
  },
} as const;

export type RiparianKeySet = keyof typeof RIPARIAN_CLOUD;

export function parseKeySet(raw: string | undefined): RiparianKeySet {
  const value = raw?.trim() || "stage";
  if (value === "stage" || value === "prod") return value;
  throw new Error(`RIPARIAN_KEY_SET must be "stage" or "prod", got "${value}".`);
}

declare const __T3CODE_BUILD_RIPARIAN_KEY_SET__: RiparianKeySet | undefined;

export const DEFAULT_RIPARIAN_CLOUD =
  RIPARIAN_CLOUD[
    typeof __T3CODE_BUILD_RIPARIAN_KEY_SET__ === "undefined"
      ? "stage"
      : __T3CODE_BUILD_RIPARIAN_KEY_SET__
  ];
