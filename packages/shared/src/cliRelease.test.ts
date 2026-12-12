import { describe, expect, it } from "vite-plus/test";

import {
  CLI_RELEASES_PAGE_URL,
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  cliReleaseDownloadBaseUrl,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("reads Riparian's flat channel folders, never upstream T3 Code's releases", () => {
    expect(CLI_RELEASES_PAGE_URL).toBe("https://github.com/RiparianAi/racode/releases");
    expect(cliReleaseDownloadBaseUrl("1.2.3")).toBe(
      "https://app.riparianai.dev/releases/t3code/stable",
    );
    expect(cliReleaseDownloadBaseUrl("1.2.4-nightly.20261211.1")).toBe(
      "https://app.riparianai.dev/releases/t3code/nightly",
    );
    expect(
      cliReleaseAssetUrl("1.2.3", "SHA256SUMS", "https://mirror.example.com/t3code/stable/"),
    ).toBe("https://mirror.example.com/t3code/stable/SHA256SUMS");
    expect(
      cliReleaseAssetUrl("1.2.3", "t3-1.2.3-linux-x64.tar.gz", "https://mirror.example.com/t3code"),
    ).toBe("https://mirror.example.com/t3code/stable/t3-1.2.3-linux-x64.tar.gz");
    expect(cliReleaseAssetUrl("1.2.3", "SHA256SUMS")).not.toMatch(/pingdotgg|\/v1\.2\.3\//);
  });
});
