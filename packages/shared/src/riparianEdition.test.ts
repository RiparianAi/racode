import { describe, expect, it } from "vite-plus/test";

import {
  RIPARIAN_BACKEND_ENV_NAMES,
  isRiparianOnPremEdition,
  isSelfHostedRelayEnabled,
  resolveBuildRiparianEdition,
} from "./riparianEdition.ts";

describe("riparianEdition", () => {
  it("builds the Cloud edition unless the build environment names On-Prem", () => {
    expect(resolveBuildRiparianEdition({})).toBe("cloud");
    expect(resolveBuildRiparianEdition({ RIPARIAN_AUTH_MODE: "clerk" })).toBe("cloud");
    expect(resolveBuildRiparianEdition({ RIPARIAN_EDITION: " OnPrem " })).toBe("onprem");
    expect(resolveBuildRiparianEdition({ RIPARIAN_AUTH_MODE: "riparian" })).toBe("onprem");
    expect(resolveBuildRiparianEdition({ VITE_RIPARIAN_AUTH_MODE: "riparian" })).toBe("onprem");
  });

  it("treats an On-Prem build or any On-Prem runtime signal as On-Prem", () => {
    expect(isRiparianOnPremEdition({})).toBe(false);
    expect(isRiparianOnPremEdition({}, "cloud")).toBe(false);
    expect(isRiparianOnPremEdition({}, "onprem")).toBe(true);
    expect(isRiparianOnPremEdition({ RIPARIAN_EDITION: "cloud" }, "onprem")).toBe(true);
    expect(isRiparianOnPremEdition({ RIPARIAN_EDITION: "onprem" }, "cloud")).toBe(true);
    expect(isRiparianOnPremEdition({ RIPARIAN_AUTH_MODE: "riparian" })).toBe(true);
    expect(isRiparianOnPremEdition({ T3CODE_SELF_HOSTED_RELAY: "1" })).toBe(true);
  });

  it("reads the self-hosted relay flag", () => {
    expect(isSelfHostedRelayEnabled({})).toBe(false);
    expect(isSelfHostedRelayEnabled({ T3CODE_SELF_HOSTED_RELAY: "0" })).toBe(false);
    expect(isSelfHostedRelayEnabled({ T3CODE_SELF_HOSTED_RELAY: "true" })).toBe(true);
    expect(isSelfHostedRelayEnabled({ T3CODE_SELF_HOSTED_RELAY: " TRUE " })).toBe(true);
  });

  it("forwards every variable the server reads to resolve its edition and endpoints", () => {
    expect(RIPARIAN_BACKEND_ENV_NAMES).toEqual(
      expect.arrayContaining([
        "RIPARIAN_EDITION",
        "RIPARIAN_AUTH_MODE",
        "RIPARIAN_SERVER_URL",
        "RIPARIAN_AUTH_BASE_URL",
        "T3CODE_SELF_HOSTED_RELAY",
        "T3CODE_MODEL_MANIFEST_URL",
      ]),
    );
  });
});
