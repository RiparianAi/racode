// oxlint-disable effecttsgo/node-builtin-import -- Build configs read key files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { RiparianEdition } from "@t3tools/shared/riparianEdition";
import {
  PROD_CLOUD_UPDATE_FEED_BASE_URL,
  resolveRiparianDesktopFeedUrl,
  RIPARIAN_T3CODE_RELEASES_PATH,
  STAGE_CLOUD_UPDATE_FEED_BASE_URL,
} from "@t3tools/shared/riparianUpdateFeed";
import {
  parseReleasePublicKeyList,
  parseReleasePublicKeySet,
  parseUpdatePublicKeyList,
  parseUpdatePublicKeySet,
} from "@t3tools/shared/riparianUpdateSignature";

type Environment = Readonly<Record<string, string | undefined>>;

export type RiparianKeySet = "stage" | "prod";

export interface RiparianUpdateBuildConfig {
  readonly keySet: RiparianKeySet;
  /** The Cloud feed root, without a channel folder. Empty on On-Prem, which reads its server. */
  readonly feedUrl: string;
  readonly allowNightly: boolean;
  /** Base64 raw Ed25519 keys for desktop `latest*.yml.sig`. */
  readonly updatePublicKeys: ReadonlyArray<string>;
  /** SPKI PEM ECDSA P-256 keys for `SHA256SUMS.sig`. */
  readonly releasePublicKeys: ReadonlyArray<string>;
}

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

export const desktopUpdateKeyPath = (repoRoot: string, keySet: RiparianKeySet) =>
  NodePath.join(repoRoot, "apps/desktop/keys", `${keySet}.pub`);
export const releaseKeyPath = (repoRoot: string, keySet: RiparianKeySet) =>
  NodePath.join(repoRoot, "apps/server/keys", `${keySet}.pub`);

export function parseKeySet(raw: string | undefined): RiparianKeySet {
  const value = raw?.trim() || "stage";
  if (value === "stage" || value === "prod") return value;
  throw new Error(`RIPARIAN_KEY_SET must be "stage" or "prod", got "${value}".`);
}

const splitList = (raw: string) =>
  raw
    .split(/[\s,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);

const splitPems = (raw: string) =>
  raw.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/gu) ?? [];

/** The Cloud feed root a build publishes to and updates from, before its channel folder. */
export function resolveCloudUpdateFeedRoot(env: Environment, keySet: RiparianKeySet): string {
  const explicit = env.RIPARIAN_UPDATE_FEED_URL?.trim();
  if (explicit) return explicit;
  const installBase = env.VITE_RIPARIAN_INSTALL_BASE_URL?.trim().replace(/\/+$/u, "");
  if (installBase) return `${installBase}${RIPARIAN_T3CODE_RELEASES_PATH}`;
  return keySet === "prod" ? PROD_CLOUD_UPDATE_FEED_BASE_URL : STAGE_CLOUD_UPDATE_FEED_BASE_URL;
}

/**
 * The update feed, channel availability and trusted keys a build bakes in. The key set picks all
 * three together: Stage Cloud offers Nightly, Prod Cloud and On-Prem only Stable. A release build
 * (`RIPARIAN_RELEASE=1`) refuses key overrides and fails without a committed key; other builds take
 * test keys from the environment, or bake none and fail closed when checking for updates.
 */
export function resolveRiparianUpdateBuildConfig({
  env,
  edition,
  repoRoot = REPO_ROOT,
  readFile = (path) => (NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : ""),
}: {
  readonly env: Environment;
  readonly edition: RiparianEdition;
  readonly repoRoot?: string;
  readonly readFile?: (path: string) => string;
}): RiparianUpdateBuildConfig {
  const keySet = parseKeySet(env.RIPARIAN_KEY_SET);
  const release = env.RIPARIAN_RELEASE?.trim() === "1";
  const updateOverride = env.RIPARIAN_UPDATE_PUBLIC_KEY?.trim();
  const releaseOverride = env.RIPARIAN_RELEASE_PUBLIC_KEY?.trim();
  if (release && (updateOverride || releaseOverride)) {
    throw new Error(
      "A release build trusts only committed keys; unset RIPARIAN_UPDATE_PUBLIC_KEY and RIPARIAN_RELEASE_PUBLIC_KEY.",
    );
  }

  const updatePath = desktopUpdateKeyPath(repoRoot, keySet);
  const releasePath = releaseKeyPath(repoRoot, keySet);
  const updateKeys = updateOverride
    ? parseUpdatePublicKeyList(splitList(updateOverride), "RIPARIAN_UPDATE_PUBLIC_KEY")
    : parseUpdatePublicKeySet(readFile(updatePath), updatePath);
  const releaseKeys = releaseOverride
    ? parseReleasePublicKeyList(splitPems(releaseOverride), "RIPARIAN_RELEASE_PUBLIC_KEY")
    : parseReleasePublicKeySet(readFile(releasePath), releasePath);
  if (release && updateKeys.length === 0) {
    throw new Error(`A release build needs an update signing key in ${updatePath}.`);
  }
  if (release && releaseKeys.length === 0) {
    throw new Error(`A release build needs a release signing key in ${releasePath}.`);
  }

  const nightlyFlag = env.RIPARIAN_ALLOW_NIGHTLY?.trim();
  const allowNightly =
    edition === "cloud" && (keySet === "stage" ? nightlyFlag !== "0" : nightlyFlag === "1");
  const feedUrl = edition === "onprem" ? "" : resolveCloudUpdateFeedRoot(env, keySet);
  if (feedUrl) {
    // Refuses upstream hosts, plain HTTP off loopback, credentials and queries at build time.
    resolveRiparianDesktopFeedUrl({
      edition: "cloud",
      channel: "latest",
      allowNightly,
      bakedFeedUrl: feedUrl,
    });
  }

  return {
    keySet,
    feedUrl: feedUrl.replace(/\/+$/u, ""),
    allowNightly,
    updatePublicKeys: updateKeys.map((key) => key.base64),
    releasePublicKeys: releaseKeys.map((key) => key.pem),
  };
}

/** Highest server migration id, from the `NNN_Name.ts` files the server registers. */
export function latestServerMigrationId(repoRoot = REPO_ROOT): number {
  const dir = NodePath.join(repoRoot, "apps/server/src/persistence/Migrations");
  const ids = NodeFS.readdirSync(dir).flatMap((name) => {
    const id = /^(\d+)_\w+\.ts$/u.exec(name)?.[1];
    return id === undefined ? [] : [Number(id)];
  });
  return Math.max(0, ...ids);
}

/**
 * Adds the build's database migration head to an electron-builder `latest*.yml`, so a desktop app
 * can check a track switch against its hosted servers' databases from the signed manifest alone.
 */
export function addDatabaseMigrationToManifest(
  manifest: string,
  databaseMigration: number,
): string {
  if (!Number.isSafeInteger(databaseMigration) || databaseMigration <= 0) {
    throw new Error(`Invalid database migration head ${databaseMigration}.`);
  }
  if (/^databaseMigration:/mu.test(manifest)) {
    throw new Error("The update manifest already names a databaseMigration.");
  }
  return `${manifest.replace(/\n*$/u, "\n")}databaseMigration: ${databaseMigration}\n`;
}

export const isDesktopUpdateManifestName = (name: string) =>
  /^latest(?:-[\w-]+)?\.yml$/u.test(name);
