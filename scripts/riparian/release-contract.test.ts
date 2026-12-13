// oxlint-disable effecttsgo/node-builtin-import -- runs the release CLIs on throwaway files and keys.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type CliArchivePlatformKey } from "@t3tools/shared/cliRelease";
import {
  parseReleasePublicKeySet,
  parseUpdatePublicKeySet,
  readSignedUpdateManifest,
  readVerifiedChecksums,
  resolveCliVersionFromChecksums,
} from "@t3tools/shared/riparianUpdateSignature";
import { afterAll, describe, expect, it } from "vite-plus/test";

import {
  addDatabaseMigrationToManifest,
  latestServerMigrationId,
} from "../lib/riparian-update-config.ts";

// The release tooling RA Code's release workflow runs, fed realistic four-platform build outputs
// and checked with the verifiers the shipped desktop app and `t3` CLI use.
const RIPARIAN = NodePath.join(import.meta.dirname);
const MANIFESTS = ["latest.yml", "latest-mac.yml", "latest-linux.yml", "latest-linux-arm64.yml"];
const CLI_KEYS: ReadonlyArray<CliArchivePlatformKey> = [
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
];
const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "racode-release-contract-"));
afterAll(() => NodeFS.rmSync(temp, { recursive: true, force: true }));

const node = (script: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.execFileSync("node", [NodePath.join(RIPARIAN, script), ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

const keysDir = NodePath.join(temp, "keys");
node("test-fixtures.mjs", ["keys", "--out", keysDir]);
const readKey = (name: string) => NodeFS.readFileSync(NodePath.join(keysDir, name), "utf8");
const updateKeys = parseUpdatePublicKeySet(readKey("update.pub"));
const releaseKeys = parseReleasePublicKeySet(readKey("release.pub"));

/** Runs the workflow's assemble, sign, checksum and (cosign-equivalent) signing steps. */
function produceRelease(channel: "nightly" | "stable", version: string): string {
  const downloaded = NodePath.join(temp, `${channel}-downloaded`);
  const out = NodePath.join(temp, `${channel}-release`);
  node("test-fixtures.mjs", [
    "downloaded",
    "--out",
    downloaded,
    "--version",
    version,
    "--channel",
    channel,
  ]);
  // The manifests get their migration head the way build-desktop-artifact.ts adds it.
  const head = latestServerMigrationId();
  for (const entry of NodeFS.readdirSync(downloaded)) {
    for (const name of NodeFS.readdirSync(NodePath.join(downloaded, entry))) {
      if (!/^latest.*\.yml$/u.test(name)) continue;
      const path = NodePath.join(downloaded, entry, name);
      const built = NodeFS.readFileSync(path, "utf8").replace(/^databaseMigration: \d+\n/mu, "");
      NodeFS.writeFileSync(path, addDatabaseMigrationToManifest(built, head));
    }
  }
  const common = ["--edition", "cloud", "--channel", channel, "--version", version];
  node("assemble-release.mjs", [
    "assemble",
    "--downloaded",
    downloaded,
    "--out",
    out,
    ...common,
    "--database-migration",
    String(head),
  ]);
  node(
    "sign-update-manifests.mjs",
    ["sign", "--dir", out, "--edition", "cloud", "--keys", NodePath.join(keysDir, "update.pub")],
    { DESKTOP_UPDATE_SIGNING_KEY_PEM: readKey("update.pem") },
  );
  node("assemble-release.mjs", ["checksums", "--dir", out, ...common]);
  const signature = NodeCrypto.sign(
    "sha256",
    NodeFS.readFileSync(NodePath.join(out, "SHA256SUMS")),
    {
      key: readKey("release.pem"),
      dsaEncoding: "der",
    },
  );
  NodeFS.writeFileSync(NodePath.join(out, "SHA256SUMS.sig"), signature.toString("base64"));
  node("assemble-release.mjs", ["verify", "--dir", out, ...common, "--stage", "complete"]);
  return out;
}

const read = (dir: string, name: string) => NodeFS.readFileSync(NodePath.join(dir, name));

describe.each([
  { channel: "nightly", version: "0.1.16-nightly.20261212.3", track: "nightly", other: "latest" },
  { channel: "stable", version: "0.1.16", track: "latest", other: "nightly" },
] as const)("an RA Code $channel release", ({ channel, version, track, other }) => {
  const dir = produceRelease(channel, version);

  it("verifies every latest*.yml as the desktop app does, on its own track only", () => {
    for (const channelFile of MANIFESTS) {
      const input = {
        edition: "cloud" as const,
        channelFile,
        rawManifest: read(dir, channelFile),
        rawSignature: read(dir, `${channelFile}.sig`),
        trustedKeys: updateKeys,
      };
      const info = readSignedUpdateManifest({ ...input, expectedChannel: track });
      expect(info.version).toBe(version);
      expect(info.databaseMigration).toBe(latestServerMigrationId());
      for (const file of info.files)
        expect(NodeFS.existsSync(NodePath.join(dir, file.url))).toBe(true);
      expect(() => readSignedUpdateManifest({ ...input, expectedChannel: other })).toThrow();
      expect(() =>
        readSignedUpdateManifest({ ...input, edition: "onprem", expectedChannel: "latest" }),
      ).toThrow();
    }
  });

  it("verifies SHA256SUMS as the t3 CLI does and resolves this version for every platform", () => {
    const checksums = readVerifiedChecksums({
      rawChecksums: read(dir, "SHA256SUMS"),
      rawSignature: read(dir, "SHA256SUMS.sig"),
      trustedKeys: releaseKeys,
    });
    const files = NodeFS.readdirSync(dir).filter((name) => !name.startsWith("SHA256SUMS"));
    expect([...checksums.keys()].toSorted()).toEqual(files.toSorted());
    for (const name of MANIFESTS) {
      expect(checksums.has(name)).toBe(true);
      expect(checksums.has(`${name}.sig`)).toBe(true);
    }
    expect(files.some((name) => name.endsWith(".blockmap"))).toBe(true);
    for (const key of CLI_KEYS) {
      expect(resolveCliVersionFromChecksums(checksums, key, channel)).toBe(version);
      expect(
        resolveCliVersionFromChecksums(
          checksums,
          key,
          channel === "nightly" ? "stable" : "nightly",
        ),
      ).toBeUndefined();
      const ext = key.startsWith("win32") ? "zip" : "tar.gz";
      expect(checksums.get(`t3-cli-${key}.${ext}`)).toBe(
        checksums.get(`t3-${version}-${key}.${ext}`),
      );
    }
  });

  it("fails both verifiers once a signed file changes", () => {
    const tampered = Buffer.concat([read(dir, "latest-mac.yml"), Buffer.from("\n")]);
    expect(() =>
      readSignedUpdateManifest({
        edition: "cloud",
        channelFile: "latest-mac.yml",
        expectedChannel: track,
        rawManifest: tampered,
        rawSignature: read(dir, "latest-mac.yml.sig"),
        trustedKeys: updateKeys,
      }),
    ).toThrow();
    expect(() =>
      readVerifiedChecksums({
        rawChecksums: Buffer.concat([read(dir, "SHA256SUMS"), Buffer.from("\n")]),
        rawSignature: read(dir, "SHA256SUMS.sig"),
        trustedKeys: releaseKeys,
      }),
    ).toThrow();
  });
});
