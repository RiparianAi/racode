import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { RiparianDesktopUpdateConfig } from "../riparian/riparianUpdateConfig.ts";
import { resolveDesktopSshCliRunner } from "./DesktopSshEnvironment.ts";

const environment = (
  riparianEdition: "cloud" | "onprem",
  appVersion = "1.2.4",
): DesktopEnvironment.DesktopEnvironment["Service"] =>
  ({
    riparianEdition,
    appVersion,
    isDevelopment: false,
    devRemoteT3ServerEntryPath: Option.none(),
  }) as unknown as DesktopEnvironment.DesktopEnvironment["Service"];

const PEM = "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n";
const build: RiparianDesktopUpdateConfig = {
  feedUrl: "https://app.riparianai.dev/releases/t3code",
  allowNightly: true,
  updatePublicKeys: [],
  releasePublicKeys: [{ pem: PEM } as RiparianDesktopUpdateConfig["releasePublicKeys"][number]],
};

describe("resolveDesktopSshCliRunner", () => {
  it("bootstraps a Cloud remote from this build's channel folder with its release keys", () => {
    expect(resolveDesktopSshCliRunner(environment("cloud"), {}, {}, build)).toEqual({
      archiveVersion: "1.2.4",
      riparianEdition: "cloud",
      releaseFeedUrl: "https://app.riparianai.dev/releases/t3code/stable",
      releaseUnavailableReason: null,
      releasePublicKeys: [PEM],
      installScriptUrl: "https://app.riparianai.dev/releases/t3code/install.sh",
    });
    expect(
      resolveDesktopSshCliRunner(environment("cloud", "1.2.5-nightly.20261211.3"), {}, {}, build)
        .releaseFeedUrl,
    ).toBe("https://app.riparianai.dev/releases/t3code/nightly");
  });

  it("uses the saved On-Prem server over the shell's", () => {
    const runner = resolveDesktopSshCliRunner(
      environment("onprem"),
      { RIPARIAN_SERVER_URL: "https://shell.example.com" },
      { riparianServerUrl: "https://saved.example.com" },
      build,
    );
    expect(runner.releaseFeedUrl).toBe("https://saved.example.com/releases/t3code");
    expect(runner.installScriptUrl).toBe("https://saved.example.com/releases/t3code/install.sh");
  });

  it("gives an unconfigured On-Prem remote no feed, even with an inherited mirror", () => {
    const runner = resolveDesktopSshCliRunner(
      environment("onprem"),
      { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/releases/t3code" },
      {},
      build,
    );
    expect(runner.releaseFeedUrl).toBeNull();
    expect(runner.releaseUnavailableReason).toMatch(/none is configured/);
    expect(runner.installScriptUrl).toBeNull();
  });

  it("refuses an off-origin On-Prem mirror and an upstream Cloud mirror", () => {
    expect(
      resolveDesktopSshCliRunner(
        environment("onprem"),
        { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/releases/t3code" },
        { riparianServerUrl: "https://saved.example.com" },
        build,
      ).releaseUnavailableReason,
    ).toMatch(/not on the configured Riparian server/);
    expect(
      resolveDesktopSshCliRunner(
        environment("cloud"),
        { T3CODE_RELEASE_BASE_URL: "https://github.com/pingdotgg/t3code/releases/download" },
        {},
        build,
      ).releaseFeedUrl,
    ).toBeNull();
  });
});
