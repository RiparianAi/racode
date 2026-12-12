#!/usr/bin/env node
// Test-only fixtures for the RA Code release tooling: throwaway keys, and the four platform
// artifacts riparian-t3code-release.yml downloads, named as release-desktop.yml uploads them.
// Usage: test-fixtures.mjs keys --out <dir> | downloaded --out <dir> --version <v> --channel <c>
//   | release --out <dir> --version <v> --channel <c> --keys <dir> [--salt <text>]

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  assembleRelease,
  cliArchiveName,
  PLATFORM_BUILDS,
  writeChecksums,
} from "./assemble-release.mjs";
import { signDirectory } from "./sign-update-manifests.mjs";

export const TEST_DATABASE_MIGRATION = 42;

/** An Ed25519 update key (PEM and `.pub` set) and a P-256 release key (PEM pair). */
export function generateKeys() {
  const update = NodeCrypto.generateKeyPairSync("ed25519");
  const rawUpdate = update.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const release = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    updatePem: update.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    updateKeys: `# Test update key.\n${rawUpdate.toString("base64")}\n`,
    releasePem: release.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    releasePub: release.publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

export function writeKeys(dir, keys = generateKeys()) {
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "update.pem"), keys.updatePem);
  NodeFS.writeFileSync(NodePath.join(dir, "update.pub"), keys.updateKeys);
  NodeFS.writeFileSync(NodePath.join(dir, "release.pem"), keys.releasePem);
  NodeFS.writeFileSync(NodePath.join(dir, "release.pub"), keys.releasePub);
  return keys;
}

export function readKeys(dir) {
  const read = (name) => NodeFS.readFileSync(NodePath.join(dir, name), "utf8");
  return {
    updatePem: read("update.pem"),
    updateKeys: read("update.pub"),
    releasePem: read("release.pem"),
    releasePub: read("release.pub"),
  };
}

const sha512 = (bytes) => NodeCrypto.createHash("sha512").update(bytes).digest("base64");

/** Writes a CLI archive as build-cli-archive.ts does: `<stem>/` with both edition stamps. */
export function writeCliArchive(
  dir,
  version,
  build,
  { edition = "cloud", clientEdition = edition } = {},
) {
  const name = cliArchiveName(version, build);
  const stem = name.slice(0, -(build.cliExt.length + 1));
  const stage = NodeFS.mkdtempSync(NodePath.join(dir, ".stage-"));
  try {
    NodeFS.mkdirSync(NodePath.join(stage, stem, "client"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(stage, stem, build.cliExt === "zip" ? "t3.exe" : "t3"),
      `t3 ${version}\n`,
    );
    if (edition !== null) {
      NodeFS.writeFileSync(
        NodePath.join(stage, stem, "riparian-edition.json"),
        `${JSON.stringify({ edition })}\n`,
      );
    }
    if (clientEdition !== null) {
      NodeFS.writeFileSync(
        NodePath.join(stage, stem, "client", "riparian-edition.json"),
        `${JSON.stringify({ edition: clientEdition })}\n`,
      );
    }
    const out = NodePath.resolve(dir, name);
    if (build.cliExt === "zip") {
      NodeChildProcess.execFileSync("zip", ["-q", "-r", "-X", out, stem], { cwd: stage });
    } else {
      NodeChildProcess.execFileSync("tar", ["-czf", out, "-C", stage, stem]);
    }
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
  return name;
}

/** The installers each platform build writes, by electron-builder's names for an edition. */
export function installersFor(build, version, channel, prefix = "RA-Code") {
  const appImage = (arch) =>
    channel === "nightly" ? `${prefix}-Nightly-${arch}.AppImage` : `${prefix}-${arch}.AppImage`;
  switch (build.desktop) {
    case "desktop-mac-arm64":
      return {
        manifestFiles: [`${prefix}-${version}-arm64.zip`, `${prefix}-${version}-arm64.dmg`],
        extra: [
          `${prefix}-${version}-arm64.zip.blockmap`,
          `${prefix}-${version}-arm64.dmg.blockmap`,
        ],
      };
    case "desktop-linux-x64":
      return { manifestFiles: [appImage("x86_64")], extra: [`${prefix}-${version}-amd64.deb`] };
    case "desktop-linux-arm64":
      return { manifestFiles: [appImage("arm64")], extra: [`${prefix}-${version}-arm64.deb`] };
    default:
      return {
        manifestFiles: [`${prefix}-${version}-x64.exe`],
        extra: [`${prefix}-${version}-x64.exe.blockmap`],
      };
  }
}

export function manifestText(version, files, databaseMigration = TEST_DATABASE_MIGRATION) {
  const lines = [`version: ${version}`, "files:"];
  for (const file of files) {
    lines.push(`  - url: ${file.name}`, `    sha512: ${file.sha512}`, `    size: ${file.size}`);
  }
  lines.push(
    `path: ${files[0].name}`,
    `sha512: ${files[0].sha512}`,
    "releaseDate: '2026-12-12T03:04:05.000Z'",
  );
  if (databaseMigration !== null) lines.push(`databaseMigration: ${databaseMigration}`);
  return `${lines.join("\n")}\n`;
}

/** Writes the downloaded artifact folders of one riparian-t3code-release.yml run. */
export function writeDownloadedArtifacts(root, { version, channel, edition = "cloud", salt = "" }) {
  const prefix = edition === "onprem" ? "RA-Code-On-Prem" : "RA-Code";
  NodeFS.mkdirSync(NodePath.join(root, "js-bundle"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "js-bundle", "ignored.js"), "ignored\n");
  for (const build of PLATFORM_BUILDS) {
    const desktopDir = NodePath.join(root, build.desktop);
    NodeFS.mkdirSync(desktopDir, { recursive: true });
    const { manifestFiles, extra } = installersFor(build, version, channel, prefix);
    const files = manifestFiles.map((name) => {
      const bytes = Buffer.from(`${name} ${salt}\n`);
      NodeFS.writeFileSync(NodePath.join(desktopDir, name), bytes);
      return { name, sha512: sha512(bytes), size: bytes.length };
    });
    for (const name of extra)
      NodeFS.writeFileSync(NodePath.join(desktopDir, name), `${name} ${salt}\n`);
    NodeFS.writeFileSync(
      NodePath.join(desktopDir, build.builtManifest),
      manifestText(version, files),
    );
    NodeFS.writeFileSync(NodePath.join(desktopDir, "builder-debug.yml"), "x: 1\n");
    const cliDir = NodePath.join(root, build.cli);
    NodeFS.mkdirSync(cliDir, { recursive: true });
    writeCliArchive(cliDir, version, build, { edition });
  }
}

/** Signs `SHA256SUMS` as `cosign sign-blob` does: base64 of a DER ECDSA P-256 signature. */
export function signChecksums(dir, releasePem) {
  const data = NodeFS.readFileSync(NodePath.join(dir, "SHA256SUMS"));
  const signature = NodeCrypto.sign("sha256", data, { key: releasePem, dsaEncoding: "der" });
  NodeFS.writeFileSync(NodePath.join(dir, "SHA256SUMS.sig"), signature.toString("base64"));
}

/** Assembles, signs and checksums a complete release in `out`, as the workflow's jobs do. */
export function buildCompleteRelease({ out, version, channel, keys, salt = "" }) {
  const downloaded = NodeFS.mkdtempSync(`${out.replace(/\/+$/u, "")}-downloaded-`);
  try {
    writeDownloadedArtifacts(downloaded, { version, channel, salt });
    assembleRelease({ downloaded, out, edition: "cloud", channel, version });
  } finally {
    NodeFS.rmSync(downloaded, { recursive: true, force: true });
  }
  signDirectory({
    dir: out,
    edition: "cloud",
    keysText: keys.updateKeys,
    keysSource: "test update keys",
    pem: keys.updatePem,
  });
  writeChecksums({ dir: out, edition: "cloud", channel, version });
  signChecksums(out, keys.releasePem);
}

function main(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2)
    options[rest[index].replace(/^--/u, "")] = rest[index + 1];
  if (command === "keys" && options.out) {
    writeKeys(options.out);
  } else if (command === "downloaded" && options.out && options.version && options.channel) {
    writeDownloadedArtifacts(options.out, { version: options.version, channel: options.channel });
  } else if (
    command === "release" &&
    options.out &&
    options.version &&
    options.channel &&
    options.keys
  ) {
    buildCompleteRelease({
      out: options.out,
      version: options.version,
      channel: options.channel,
      keys: readKeys(options.keys),
      salt: options.salt ?? "",
    });
  } else {
    throw new Error("usage: test-fixtures.mjs <keys|downloaded|release> --out <dir> [...]");
  }
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2));
}
