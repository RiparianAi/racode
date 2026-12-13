// oxlint-disable effecttsgo/node-builtin-import -- tests generate throwaway signing keys.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  addDatabaseMigrationToManifest,
  desktopUpdateKeyPath,
  isDesktopUpdateManifestName,
  releaseKeyPath,
  resolveRiparianUpdateBuildConfig,
} from "./riparian-update-config.ts";

const ed25519Key = () =>
  NodeCrypto.generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
const p256Pem = () =>
  NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .publicKey.export({ format: "pem", type: "spki" })
    .toString();

const files = (entries: Record<string, string>) => (path: string) => entries[path] ?? "";
const placeholder = "# Empty until the key is created.\n";

describe("resolveRiparianUpdateBuildConfig", () => {
  const repoRoot = "/repo";

  it("runs the release workflow as a release build that the committed Stage keys pass", () => {
    const root = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");
    const workflow = NodeFS.readFileSync(
      NodePath.join(root, ".github/workflows/riparian-t3code-release.yml"),
      "utf8",
    );
    expect(workflow).toMatch(/^env:\n(?: {2}.*\n)*? {2}RIPARIAN_RELEASE: "1"$/mu);
    for (const edition of ["cloud", "onprem"] as const) {
      const config = resolveRiparianUpdateBuildConfig({
        env: { RIPARIAN_RELEASE: "1" },
        edition,
        repoRoot: root,
      });
      expect(config.updatePublicKeys.length).toBeGreaterThan(0);
      expect(config.releasePublicKeys.length).toBeGreaterThan(0);
    }
  });

  it("runs every desktop and CLI build the release workflow calls as a release build", () => {
    const root = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");
    const read = (name: string) =>
      NodeFS.readFileSync(NodePath.join(root, ".github/workflows", name), "utf8");
    const desktop = read("release-desktop.yml");
    expect(desktop).toMatch(
      /^ {6}riparian_release:\n {8}required: false\n {8}default: false\n {8}type: boolean$/mu,
    );
    expect(desktop).toMatch(
      /^ {2}build:\n(?: {4}.*\n)*? {4}env:\n(?: {6}.*\n)*? {6}RIPARIAN_RELEASE: \$\{\{ inputs\.riparian_release && '1' \|\| '' \}\}$/mu,
    );
    const calls = read("riparian-t3code-release.yml")
      .split(/^ {4}uses: \.\/\.github\/workflows\/release-desktop\.yml\n/mu)
      .slice(1);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call).toMatch(/^ {4}with:\n(?: {6}.*\n)*? {6}riparian_release: true$/mu);
    }
  });

  it("fails a release build closed on empty committed key files", () => {
    const readFile = files({
      [desktopUpdateKeyPath(repoRoot, "stage")]: placeholder,
      [releaseKeyPath(repoRoot, "stage")]: p256Pem(),
    });
    expect(() =>
      resolveRiparianUpdateBuildConfig({
        env: { RIPARIAN_RELEASE: "1" },
        edition: "cloud",
        repoRoot,
        readFile,
      }),
    ).toThrow(/needs an update signing key/);
    expect(() =>
      resolveRiparianUpdateBuildConfig({
        env: { RIPARIAN_RELEASE: "1", RIPARIAN_KEY_SET: "prod" },
        edition: "onprem",
        repoRoot,
        readFile: files({ [desktopUpdateKeyPath(repoRoot, "prod")]: ed25519Key() }),
      }),
    ).toThrow(/needs a release signing key/);
  });

  it("refuses key overrides in a release build", () => {
    expect(() =>
      resolveRiparianUpdateBuildConfig({
        env: { RIPARIAN_RELEASE: "1", RIPARIAN_UPDATE_PUBLIC_KEY: ed25519Key() },
        edition: "cloud",
        repoRoot,
        readFile: files({}),
      }),
    ).toThrow(/trusts only committed keys/);
    expect(() =>
      resolveRiparianUpdateBuildConfig({
        env: { RIPARIAN_RELEASE: "1", RIPARIAN_RELEASE_PUBLIC_KEY: p256Pem() },
        edition: "cloud",
        repoRoot,
        readFile: files({}),
      }),
    ).toThrow(/trusts only committed keys/);
  });

  it("bakes the selected key set's committed keys into a release build", () => {
    const update = ed25519Key();
    const release = p256Pem();
    const config = resolveRiparianUpdateBuildConfig({
      env: { RIPARIAN_RELEASE: "1", RIPARIAN_KEY_SET: "prod" },
      edition: "cloud",
      repoRoot,
      readFile: files({
        [desktopUpdateKeyPath(repoRoot, "prod")]: `# prod\n${update}\n`,
        [releaseKeyPath(repoRoot, "prod")]: release,
      }),
    });
    expect(config.updatePublicKeys).toEqual([update]);
    expect(config.releasePublicKeys).toEqual([release.trim() + "\n"]);
  });

  it("takes test keys from the environment, or bakes none, outside a release", () => {
    const update = [ed25519Key(), ed25519Key()];
    const release = p256Pem();
    const overridden = resolveRiparianUpdateBuildConfig({
      env: { RIPARIAN_UPDATE_PUBLIC_KEY: update.join(","), RIPARIAN_RELEASE_PUBLIC_KEY: release },
      edition: "cloud",
      repoRoot,
      readFile: files({}),
    });
    expect(overridden.updatePublicKeys).toEqual(update);
    expect(overridden.releasePublicKeys).toHaveLength(1);
    const empty = resolveRiparianUpdateBuildConfig({
      env: {},
      edition: "cloud",
      repoRoot,
      readFile: files({}),
    });
    expect(empty.updatePublicKeys).toEqual([]);
    expect(empty.releasePublicKeys).toEqual([]);
  });

  it("binds the feed and Nightly to the key set, and gives On-Prem neither", () => {
    const resolve = (env: Record<string, string>, edition: "cloud" | "onprem" = "cloud") =>
      resolveRiparianUpdateBuildConfig({ env, edition, repoRoot, readFile: files({}) });
    expect(resolve({})).toMatchObject({
      keySet: "stage",
      feedUrl: "https://app.riparianai.dev/releases/t3code",
      allowNightly: true,
    });
    expect(resolve({ RIPARIAN_ALLOW_NIGHTLY: "0" }).allowNightly).toBe(false);
    expect(resolve({ RIPARIAN_KEY_SET: "prod" })).toMatchObject({
      feedUrl: "https://app.riparian.ai/releases/t3code",
      allowNightly: false,
    });
    expect(resolve({ RIPARIAN_KEY_SET: "prod", RIPARIAN_ALLOW_NIGHTLY: "1" }).allowNightly).toBe(
      true,
    );
    expect(resolve({ VITE_RIPARIAN_INSTALL_BASE_URL: "https://stage.example.com/" }).feedUrl).toBe(
      "https://stage.example.com/releases/t3code",
    );
    expect(
      resolve({
        RIPARIAN_UPDATE_FEED_URL: "https://feed.example.com/t3code/",
        VITE_RIPARIAN_INSTALL_BASE_URL: "https://stage.example.com",
      }).feedUrl,
    ).toBe("https://feed.example.com/t3code");
    expect(
      resolve(
        {
          RIPARIAN_UPDATE_FEED_URL: "https://feed.example.com/t3code",
          RIPARIAN_ALLOW_NIGHTLY: "1",
        },
        "onprem",
      ),
    ).toMatchObject({ feedUrl: "", allowNightly: false });
    expect(() =>
      resolve({ RIPARIAN_UPDATE_FEED_URL: "https://github.com/pingdotgg/t3code/releases" }),
    ).toThrow(/upstream/);
    expect(() => resolve({ RIPARIAN_KEY_SET: "dev" })).toThrow(/RIPARIAN_KEY_SET/);
  });
});

describe("desktop update manifests", () => {
  it("adds the migration head once to latest*.yml files", () => {
    expect(addDatabaseMigrationToManifest("version: 1.2.3\n", 42)).toBe(
      "version: 1.2.3\ndatabaseMigration: 42\n",
    );
    expect(addDatabaseMigrationToManifest("version: 1.2.3", 42)).toBe(
      "version: 1.2.3\ndatabaseMigration: 42\n",
    );
    expect(() => addDatabaseMigrationToManifest("databaseMigration: 1\n", 42)).toThrow(/already/);
    expect(() => addDatabaseMigrationToManifest("version: 1\n", 0)).toThrow(/Invalid/);
    for (const name of [
      "latest.yml",
      "latest-mac.yml",
      "latest-linux.yml",
      "latest-linux-arm64.yml",
    ]) {
      expect(isDesktopUpdateManifestName(name)).toBe(true);
    }
    expect(isDesktopUpdateManifestName("builder-debug.yml")).toBe(false);
    expect(isDesktopUpdateManifestName("latest-mac.yml.sig")).toBe(false);
  });
});
