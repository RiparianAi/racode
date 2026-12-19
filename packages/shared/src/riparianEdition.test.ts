import { describe, expect, it } from "vite-plus/test";

import {
  RIPARIAN_BACKEND_ENV_NAMES,
  RIPARIAN_DESKTOP_SCHEMES,
  defaultRiparianHomeDirName,
  getRiparianEditionIdentity,
  isRiparianOnPremEdition,
  isSelfHostedRelayEnabled,
  normalizeRiparianServerUrl,
  parseRiparianEdition,
  resolveBuildRiparianEdition,
  riparianDesktopScheme,
} from "./riparianEdition.ts";

describe("riparianEdition", () => {
  it("builds the Cloud edition unless the build environment names On-Prem", () => {
    expect(resolveBuildRiparianEdition({})).toBe("cloud");
    expect(resolveBuildRiparianEdition({ RIPARIAN_EDITION: "" })).toBe("cloud");
    expect(resolveBuildRiparianEdition({ RIPARIAN_AUTH_MODE: "clerk" })).toBe("cloud");
    expect(resolveBuildRiparianEdition({ RIPARIAN_EDITION: " OnPrem " })).toBe("onprem");
    expect(resolveBuildRiparianEdition({ RIPARIAN_EDITION: "CLOUD" })).toBe("cloud");
    expect(resolveBuildRiparianEdition({ RIPARIAN_AUTH_MODE: "riparian" })).toBe("onprem");
    expect(resolveBuildRiparianEdition({ VITE_RIPARIAN_AUTH_MODE: "riparian" })).toBe("onprem");
  });

  it("lets an explicit edition win over the auth mode fallback", () => {
    expect(
      resolveBuildRiparianEdition({ RIPARIAN_EDITION: "cloud", RIPARIAN_AUTH_MODE: "riparian" }),
    ).toBe("cloud");
  });

  it("fails closed on an unknown explicit edition", () => {
    for (const value of ["on-prem", "enterprise", "clerk", "onprem2"]) {
      expect(() => resolveBuildRiparianEdition({ RIPARIAN_EDITION: value })).toThrow();
      expect(() => parseRiparianEdition(value)).toThrow(/Unknown RA Code edition/u);
    }
    expect(parseRiparianEdition(" ONPREM ")).toBe("onprem");
    expect(parseRiparianEdition("cloud")).toBe("cloud");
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
        "T3CODE_RELEASE_BASE_URL",
      ]),
    );
  });

  it("gives Cloud and On-Prem disjoint identities so both install side by side", () => {
    const cloud = getRiparianEditionIdentity("cloud");
    const onPrem = getRiparianEditionIdentity("onprem");
    expect(cloud).toMatchObject({
      authMode: "clerk",
      baseName: "RA Code",
      appId: "ai.riparian.racode",
      packageName: "racode",
      scheme: "racode",
      homeDirName: ".racode",
      wslHomeDirName: ".racode",
    });
    expect(onPrem).toMatchObject({
      authMode: "riparian",
      baseName: "RA Code On-Prem",
      appId: "ai.riparian.racode.onprem",
      packageName: "racode-onprem",
      scheme: "racode-onprem",
      wslHomeDirName: ".racode-onprem",
      legacyProfileNames: [],
    });
    for (const key of [
      "authMode",
      "baseName",
      "appId",
      "devAppId",
      "packageName",
      "artifactPrefix",
      "userDataDirName",
      "devUserDataDirName",
      "homeDirName",
      "wslHomeDirName",
      "scheme",
      "devScheme",
      "executableName",
      "linuxWmClass",
      "linuxDesktopEntryName",
      "devLinuxDesktopEntryName",
      "linuxMetainfoId",
    ] as const) {
      expect(onPrem[key], key).not.toBe(cloud[key]);
    }
    const onPremNames = new Set(
      [onPrem.userDataDirName, onPrem.devUserDataDirName, onPrem.scheme, onPrem.devScheme].map(
        String,
      ),
    );
    for (const name of [
      cloud.userDataDirName,
      cloud.devUserDataDirName,
      cloud.scheme,
      cloud.devScheme,
      ...cloud.legacyProfileNames,
    ]) {
      expect(onPremNames.has(name), name).toBe(false);
    }
  });

  it("defaults server home directories to .racode / .racode-onprem, never .t3", () => {
    expect(defaultRiparianHomeDirName({})).toBe(".racode");
    expect(defaultRiparianHomeDirName({}, "cloud")).toBe(".racode");
    expect(defaultRiparianHomeDirName({}, "onprem")).toBe(".racode-onprem");
    expect(defaultRiparianHomeDirName({ RIPARIAN_AUTH_MODE: "riparian" })).toBe(".racode-onprem");
    expect(defaultRiparianHomeDirName({ T3CODE_SELF_HOSTED_RELAY: "1" })).toBe(".racode-onprem");
  });

  it("names each edition's deep-link scheme", () => {
    expect(riparianDesktopScheme("cloud", false)).toBe("racode");
    expect(riparianDesktopScheme("cloud", true)).toBe("racode-dev");
    expect(riparianDesktopScheme("onprem", false)).toBe("racode-onprem");
    expect(riparianDesktopScheme("onprem", true)).toBe("racode-onprem-dev");
    expect(new Set(RIPARIAN_DESKTOP_SCHEMES).size).toBe(4);
  });

  it("normalizes On-Prem server URLs to a secure origin", () => {
    expect(normalizeRiparianServerUrl(" https://riparian.example.com/ ")).toBe(
      "https://riparian.example.com",
    );
    expect(normalizeRiparianServerUrl("http://10.0.0.5:8090")).toBe("http://10.0.0.5:8090");
    expect(normalizeRiparianServerUrl("http://riparian.internal:8091/")).toBe(
      "http://riparian.internal:8091",
    );
    expect(normalizeRiparianServerUrl("http://localhost:8090")).toBe("http://localhost:8090");
    for (const value of [
      "",
      "not a url",
      "http://riparian.example.com",
      "https://user:pass@riparian.example.com",
      "https://riparian.example.com/api",
      "https://riparian.example.com/?x=1",
      "https://riparian.example.com/#x",
      "ftp://riparian.example.com",
      "https://app.t3.codes",
      "https://t3.codes.",
      "https://relay.pingdotgg.com",
    ]) {
      expect(normalizeRiparianServerUrl(value), value).toBeNull();
    }
  });
});
