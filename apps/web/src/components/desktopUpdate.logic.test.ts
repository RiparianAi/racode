import { describe, expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";

import {
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateActionError,
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
  getManualUpdateGuidance,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("desktop update button state", () => {
  it("explains a restart refused because the downloaded version changed", () => {
    const result = {
      accepted: false,
      completed: false,
      state: { ...baseState, status: "downloaded" as const, downloadedVersion: "1.2.0" },
    };
    expect(getDesktopUpdateActionError(result, "1.1.0")).toContain("1.2.0");
    expect(getDesktopUpdateActionError(result, "1.2.0")).toBeNull();
    expect(getDesktopUpdateActionError(result)).toBeNull();
  });

  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const install = installDesktopUpdate({
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      installUpdate: async () => {
        // A retry's pre-install check can restore the previous failure before the restart starts.
        emit(failed);
        return { accepted: true, completed: false, state: downloaded };
      },
    });
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });
});

describe("manual updates", () => {
  it("gives macOS its own guidance and keeps the AppImage guidance on Linux", () => {
    for (const platform of ["MacIntel", "darwin"]) {
      expect(getManualUpdateGuidance(platform), platform).toContain("This macOS build");
    }
    expect(getManualUpdateGuidance("Linux x86_64")).toContain("AppImage");
  });

  it("promises to replace an Intel build only when updates install themselves", () => {
    const intel: DesktopUpdateState = { ...baseState, hostArch: "arm64" };
    expect(getArm64IntelBuildWarningDescription(intel)).toContain("next app update will replace");
    for (const status of ["idle", "manual", "error"] as const) {
      const description = getArm64IntelBuildWarningDescription({
        ...intel,
        enabled: false,
        status,
      });
      expect(description, status).toContain("Download and install the Apple Silicon build");
    }
  });
});

describe("desktop update release links", () => {
  it("defaults to RA Code releases and keeps a valid configured repository", () => {
    expect(getDesktopUpdateReleaseHistoryUrl(undefined)).toBe(
      "https://github.com/RiparianAi/racode/releases",
    );
    expect(getDesktopUpdateReleaseUrl("1.2.3", "not a repo")).toBe(
      "https://github.com/RiparianAi/racode/releases/tag/v1.2.3",
    );
    expect(getDesktopUpdateReleaseHistoryUrl("Example/fork")).toBe(
      "https://github.com/Example/fork/releases",
    );
  });

  it("never links RA Code On-Prem to GitHub", () => {
    expect(getDesktopUpdateReleaseUrl("1.2.3", undefined, true)).toBeNull();
    expect(getDesktopUpdateReleaseHistoryUrl(undefined, true)).toBeNull();
    expect(getDesktopUpdateReleaseUrl("1.2.3", undefined, false)).not.toMatch(/pingdotgg/);
  });
});
