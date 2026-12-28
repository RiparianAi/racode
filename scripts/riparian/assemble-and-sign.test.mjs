// Run with: node --test scripts/riparian/assemble-and-sign.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  assembleRelease,
  cliAliasName,
  cliArchiveName,
  cliArchiveStem,
  parseUpdateManifest,
  PLATFORM_BUILDS,
  REQUIRED_MANIFESTS,
  verifyRelease,
  writeChecksums,
} from "./assemble-release.mjs";
import {
  keyId,
  parseKeySet,
  signDirectory,
  signingPayload,
  verifyDirectory,
} from "./sign-update-manifests.mjs";
import {
  generateKeys,
  manifestText,
  TEST_DATABASE_MIGRATION,
  writeCliArchive,
  writeDownloadedArtifacts,
} from "./test-fixtures.mjs";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");
const STABLE = "0.1.16";
const keys = generateKeys();

function tempDir() {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "racode-release-"));
}

function downloaded(options = {}) {
  const root = tempDir();
  writeDownloadedArtifacts(root, { version: STABLE, channel: "stable", ...options });
  return root;
}

function assemble(root, overrides = {}) {
  const out = NodePath.join(tempDir(), "release");
  const result = assembleRelease({
    downloaded: root,
    out,
    edition: "cloud",
    channel: "stable",
    version: STABLE,
    ...overrides,
  });
  return { out, ...result };
}

const build = (name) =>
  PLATFORM_BUILDS.find((candidate) => candidate.desktop === name || candidate.cli === name);

NodeTest.test(
  "assembles four platforms into one flat release with latest*.yml, blockmaps and CLI aliases",
  () => {
    const { out, files, databaseMigration } = assemble(downloaded());
    for (const name of REQUIRED_MANIFESTS) NodeAssert.ok(files.includes(name), name);
    NodeAssert.ok(!files.includes("builder-debug.yml"));
    NodeAssert.ok(!files.includes("latest-win-x64.yml"));
    NodeAssert.ok(!files.some((name) => name.startsWith("nightly")));
    NodeAssert.ok(files.includes("RA-Code-0.1.16-x64.exe.blockmap"));
    NodeAssert.ok(files.includes("RA-Code-x86_64.AppImage"));
    NodeAssert.ok(!files.includes("ignored.js"));
    NodeAssert.equal(databaseMigration, TEST_DATABASE_MIGRATION);
    for (const platform of PLATFORM_BUILDS) {
      const archive = NodeFS.readFileSync(NodePath.join(out, cliArchiveName(STABLE, platform)));
      NodeAssert.deepEqual(
        NodeFS.readFileSync(NodePath.join(out, cliAliasName(platform))),
        archive,
      );
    }
    NodeAssert.equal(
      parseUpdateManifest(
        NodeFS.readFileSync(NodePath.join(out, "latest.yml"), "utf8"),
        "latest.yml",
      ).path,
      "RA-Code-0.1.16-x64.exe",
    );
  },
);

NodeTest.test("checks the manifests' databaseMigration against the build's migration head", () => {
  NodeAssert.doesNotThrow(() =>
    assemble(downloaded(), { databaseMigration: TEST_DATABASE_MIGRATION }),
  );
  NodeAssert.throws(
    () => assemble(downloaded(), { databaseMigration: 43 }),
    /databaseMigration is 42, not 43/,
  );
});

NodeTest.test("refuses a missing platform build, manifest or CLI archive", () => {
  for (const name of ["desktop-linux-arm64", "cli-win-x64"]) {
    const root = downloaded();
    NodeFS.rmSync(NodePath.join(root, name), { recursive: true });
    NodeAssert.throws(() => assemble(root), new RegExp(`${name} build artifact is missing`));
  }
  const root = downloaded();
  NodeFS.rmSync(NodePath.join(root, "desktop-win-x64", "latest-win-x64.yml"));
  NodeAssert.throws(() => assemble(root), /desktop-win-x64 has no latest-win-x64.yml/);
});

NodeTest.test("refuses nightly*.yml, unexpected manifests and unknown build artifacts", () => {
  let root = downloaded();
  NodeFS.writeFileSync(
    NodePath.join(root, "desktop-linux-x64", "nightly-linux.yml"),
    "version: x\n",
  );
  NodeAssert.throws(() => assemble(root), /nightly-linux.yml/);
  root = downloaded();
  NodeFS.mkdirSync(NodePath.join(root, "desktop-win-arm64"));
  NodeAssert.throws(() => assemble(root), /Unexpected build artifact desktop-win-arm64/);
  root = downloaded();
  NodeFS.writeFileSync(NodePath.join(root, "cli-linux-x64", "t3-0.0.1-linux-x64.tar.gz"), "x");
  NodeAssert.throws(() => assemble(root), /cli-linux-x64 must hold only/);
});

NodeTest.test("refuses orphan blockmaps, dot files, symlinks, folders and install scripts", () => {
  const cases = [
    ["RA-Code-0.1.16-x64.msi.blockmap", "file", /has no installer beside it/],
    [".hidden", "file", /dot file/],
    ["install.sh", "file", /install scripts/],
    ["RA-Code-link", "symlink", /isn't a regular file/],
    ["RA-Code-sub", "folder", /isn't a regular file/],
  ];
  for (const [name, kind, error] of cases) {
    const root = downloaded();
    const path = NodePath.join(root, "desktop-win-x64", name);
    if (kind === "file") NodeFS.writeFileSync(path, "x");
    if (kind === "symlink") NodeFS.symlinkSync("latest-win-x64.yml", path);
    if (kind === "folder") NodeFS.mkdirSync(path);
    NodeAssert.throws(() => assemble(root), error, name);
  }
});

NodeTest.test("refuses upstream, other-edition and duplicated artifact names", () => {
  let root = downloaded();
  NodeFS.writeFileSync(NodePath.join(root, "desktop-mac-arm64", "T3-Code-0.1.16-arm64.dmg"), "x");
  NodeAssert.throws(() => assemble(root), /isn't an RA Code cloud artifact/);
  root = downloaded();
  NodeFS.writeFileSync(
    NodePath.join(root, "desktop-mac-arm64", "RA-Code-On-Prem-0.1.16-arm64.dmg"),
    "x",
  );
  NodeAssert.throws(() => assemble(root), /isn't an RA Code cloud artifact/);
  root = downloaded();
  NodeFS.writeFileSync(NodePath.join(root, "desktop-linux-arm64", "RA-Code-0.1.16-amd64.deb"), "x");
  NodeAssert.throws(() => assemble(root), /Two build artifacts hold/);
});

NodeTest.test("assembles an On-Prem stable release and refuses Cloud artifacts in it", () => {
  const onprem = () => {
    const root = tempDir();
    writeDownloadedArtifacts(root, { version: STABLE, channel: "stable", edition: "onprem" });
    return root;
  };
  const options = { edition: "onprem", channel: "stable", version: STABLE };
  const { out, files } = assemble(onprem(), options);
  for (const name of REQUIRED_MANIFESTS) NodeAssert.ok(files.includes(name), name);
  NodeAssert.ok(files.includes("RA-Code-On-Prem-0.1.16-arm64.dmg"));
  NodeAssert.ok(files.includes("RA-Code-On-Prem-x86_64.AppImage"));
  NodeAssert.ok(files.includes("RA-Code-On-Prem-0.1.16-x64.exe"));
  NodeAssert.ok(!files.some((name) => /^RA-Code-(?!On-Prem-)/.test(name)));
  for (const platform of PLATFORM_BUILDS) {
    NodeAssert.deepEqual(
      NodeFS.readFileSync(NodePath.join(out, cliAliasName(platform))),
      NodeFS.readFileSync(NodePath.join(out, cliArchiveName(STABLE, platform))),
    );
  }
  NodeAssert.doesNotThrow(() => verifyRelease({ dir: out, ...options, stage: "unsigned" }));

  let root = onprem();
  const cli = NodePath.join(root, "cli-linux-x64");
  NodeFS.rmSync(cli, { recursive: true });
  NodeFS.mkdirSync(cli);
  writeCliArchive(cli, STABLE, build("cli-linux-x64"), { edition: "cloud" });
  NodeAssert.throws(() => assemble(root, options), /names cloud, not onprem/);

  root = onprem();
  NodeFS.writeFileSync(NodePath.join(root, "desktop-mac-arm64", "RA-Code-0.1.16-arm64.dmg"), "x");
  NodeAssert.throws(() => assemble(root, options), /isn't an RA Code onprem artifact/);
});

NodeTest.test("refuses a nightly AppImage in a stable release", () => {
  const root = tempDir();
  writeDownloadedArtifacts(root, { version: STABLE, channel: "stable" });
  const stableOut = NodePath.join(tempDir(), "release");
  NodeAssert.doesNotThrow(() =>
    assembleRelease({
      downloaded: root,
      out: stableOut,
      edition: "cloud",
      channel: "stable",
      version: STABLE,
    }),
  );
  NodeFS.writeFileSync(NodePath.join(stableOut, "RA-Code-Nightly-x86_64.AppImage"), "x");
  NodeAssert.throws(
    () =>
      verifyRelease({
        dir: stableOut,
        edition: "cloud",
        channel: "stable",
        version: STABLE,
        stage: "unsigned",
      }),
    /nightly build in a stable release/,
  );
});

NodeTest.test("refuses CLI archives with missing or mismatched edition stamps", () => {
  const cases = [
    [{ edition: null }, /has no t3-.*\/riparian-edition.json/],
    [{ clientEdition: null }, /has no t3-.*\/client\/riparian-edition.json/],
    [{ edition: "onprem" }, /names onprem, not cloud/],
    [{ clientEdition: "onprem" }, /client\/riparian-edition.json names onprem/],
  ];
  for (const name of ["cli-linux-x64", "cli-win-x64"]) {
    for (const [stamps, error] of cases) {
      const root = downloaded();
      const dir = NodePath.join(root, name);
      NodeFS.rmSync(dir, { recursive: true });
      NodeFS.mkdirSync(dir);
      writeCliArchive(dir, STABLE, build(name), stamps);
      NodeAssert.throws(() => assemble(root), error, `${name} ${JSON.stringify(stamps)}`);
    }
  }
  NodeAssert.equal(cliArchiveStem(STABLE, build("cli-linux-x64")), "t3-linux-x64");
  NodeAssert.equal(cliArchiveStem(STABLE, build("cli-linux-arm64")), "t3-linux-arm64");
  NodeAssert.equal(cliArchiveStem(STABLE, build("cli-mac-arm64")), `t3-${STABLE}-darwin-arm64`);
  NodeAssert.equal(cliArchiveStem(STABLE, build("cli-win-x64")), `t3-${STABLE}-win32-x64`);
  for (const [name, stem, error] of [
    ["cli-linux-x64", `t3-${STABLE}-linux-x64`, /outside t3-linux-x64\//],
    ["cli-win-x64", "t3-win32-x64", new RegExp(`outside t3-${STABLE}-win32-x64/`)],
  ]) {
    const root = downloaded();
    const dir = NodePath.join(root, name);
    NodeFS.rmSync(dir, { recursive: true });
    NodeFS.mkdirSync(dir);
    writeCliArchive(dir, STABLE, build(name), { stem });
    NodeAssert.throws(() => assemble(root), error, `${name} ${stem}`);
  }
});

NodeTest.test(
  "refuses manifests with the wrong version, no migration, or installers that don't match",
  () => {
    const rewrite = (mutate) => {
      const root = downloaded();
      const path = NodePath.join(root, "desktop-linux-x64", "latest-linux.yml");
      NodeFS.writeFileSync(path, mutate(NodeFS.readFileSync(path, "utf8")));
      return root;
    };
    NodeAssert.throws(
      () => assemble(rewrite((text) => text.replace(STABLE, "0.1.15"))),
      /names version 0.1.15/,
    );
    NodeAssert.throws(
      () => assemble(rewrite((text) => text.replace(/databaseMigration: \d+\n/u, ""))),
      /no positive databaseMigration/,
    );
    NodeAssert.throws(
      () =>
        assemble(rewrite((text) => text.replace("databaseMigration: 42", "databaseMigration: 41"))),
      /disagree on databaseMigration/,
    );
    const root = downloaded();
    NodeFS.appendFileSync(
      NodePath.join(root, "desktop-linux-x64", "RA-Code-x86_64.AppImage"),
      "tampered",
    );
    NodeAssert.throws(() => assemble(root), /doesn't match the sha512 latest-linux.yml gives it/);
    NodeAssert.throws(
      () =>
        assemble(
          rewrite((text) => text.replaceAll("RA-Code-x86_64.AppImage", "RA-Code-missing.AppImage")),
        ),
      /isn't an installer in the release/,
    );
    NodeAssert.throws(
      () => assemble(rewrite((text) => `${text}releaseNotes: |\n  multi\n`)),
      /doesn't read|isn't in the form/,
    );
    NodeAssert.throws(
      () => assemble(rewrite((text) => `${text}version: again\n`)),
      /repeats version/,
    );
  },
);

NodeTest.test("parses only the plain YAML subset electron-builder writes", () => {
  const files = [{ name: "RA-Code-1.2.3-x64.exe", sha512: "a".repeat(86) + "==", size: 1 }];
  const info = parseUpdateManifest(manifestText("1.2.3", files), "latest.yml");
  NodeAssert.equal(info.version, "1.2.3");
  NodeAssert.equal(info.releaseDate, "2026-12-12T03:04:05.000Z");
  NodeAssert.equal(info.files[0].size, 1);
  for (const bad of [
    "<<: *x\n",
    "files: []\n",
    "x: &a 1\n",
    "x: !!str 1\n",
    "\tx: 1\n",
    "x: 1 # note\n",
  ]) {
    NodeAssert.throws(
      () => parseUpdateManifest(`version: 1.2.3\n${bad}`, "latest.yml"),
      undefined,
      bad,
    );
  }
});

NodeTest.test(
  "signs the four manifests for RA Code cloud and verifies them against the key set",
  () => {
    const { out } = assemble(downloaded());
    const results = signDirectory({
      dir: out,
      edition: "cloud",
      keysText: keys.updateKeys,
      keysSource: "test",
      pem: keys.updatePem,
    });
    NodeAssert.deepEqual(
      results.map((result) => result.manifestName),
      [...REQUIRED_MANIFESTS],
    );
    const kid = parseKeySet(keys.updateKeys)[0].kid;
    for (const name of REQUIRED_MANIFESTS) {
      const sidecar = NodeFS.readFileSync(NodePath.join(out, `${name}.sig`), "utf8");
      NodeAssert.match(sidecar, new RegExp(`^v1 ${kid} [A-Za-z0-9+/]{86}==\\n$`, "u"));
      const raw = NodeFS.readFileSync(NodePath.join(out, name));
      const signature = Buffer.from(sidecar.trim().split(" ")[2], "base64");
      const payload = Buffer.concat([
        Buffer.from(`riparian-racode-update-v1\ncloud\n${name}\n`),
        raw,
      ]);
      NodeAssert.deepEqual(signingPayload("cloud", name, raw), payload);
      NodeAssert.ok(
        NodeCrypto.verify(null, payload, parseKeySet(keys.updateKeys)[0].keyObject, signature),
      );
    }
    NodeAssert.throws(
      () =>
        verifyDirectory({
          dir: out,
          edition: "onprem",
          keysText: keys.updateKeys,
          keysSource: "test",
        }),
      /doesn't verify for RA Code onprem/,
    );
    const other = generateKeys();
    NodeAssert.throws(
      () =>
        verifyDirectory({
          dir: out,
          edition: "cloud",
          keysText: other.updateKeys,
          keysSource: "other",
        }),
      /untrusted key/,
    );
    NodeFS.appendFileSync(NodePath.join(out, "latest-mac.yml"), "\n");
    NodeAssert.throws(
      () =>
        verifyDirectory({
          dir: out,
          edition: "cloud",
          keysText: keys.updateKeys,
          keysSource: "test",
        }),
      /latest-mac.yml.sig doesn't verify/,
    );
  },
);

NodeTest.test("refuses a signing key that isn't in the key set, and keys of the wrong type", () => {
  const { out } = assemble(downloaded());
  const other = generateKeys();
  NodeAssert.throws(
    () =>
      signDirectory({
        dir: out,
        edition: "cloud",
        keysText: keys.updateKeys,
        keysSource: "test",
        pem: other.updatePem,
      }),
    /isn't in test/,
  );
  NodeAssert.throws(
    () =>
      signDirectory({
        dir: out,
        edition: "cloud",
        keysText: keys.updateKeys,
        keysSource: "test",
        pem: keys.releasePem,
      }),
    /isn't an Ed25519 key/,
  );
  NodeAssert.throws(
    () =>
      signDirectory({
        dir: out,
        edition: "cloud",
        keysText: keys.updateKeys,
        keysSource: "test",
        pem: "",
      }),
    /unset or empty/,
  );
  NodeAssert.throws(() => parseKeySet("# only comments\n"), /holds no Ed25519 key/);
});

NodeTest.test("the committed Stage update key set parses with the documented key id", () => {
  const text = NodeFS.readFileSync(NodePath.join(ROOT, "apps/desktop/keys/stage.pub"), "utf8");
  const [key] = parseKeySet(text);
  NodeAssert.equal(key.kid, "7OBK_iTLm8TGxKT9");
  NodeAssert.equal(keyId(Buffer.alloc(32)), keyId(Buffer.alloc(32)));
});

NodeTest.test(
  "SHA256SUMS lists every file, including the .yml.sig sidecars, only once they all exist",
  () => {
    const { out } = assemble(downloaded());
    const options = { dir: out, edition: "cloud", channel: "stable", version: STABLE };
    NodeAssert.throws(() => writeChecksums(options), /has no latest.yml.sig/);
    signDirectory({
      dir: out,
      edition: "cloud",
      keysText: keys.updateKeys,
      keysSource: "test",
      pem: keys.updatePem,
    });
    const text = writeChecksums(options);
    const names = text
      .trim()
      .split("\n")
      .map((line) => line.slice(66));
    NodeAssert.deepEqual(names, [...names].sort());
    for (const name of [...REQUIRED_MANIFESTS, ...REQUIRED_MANIFESTS.map((m) => `${m}.sig`)])
      NodeAssert.ok(names.includes(name), name);
    NodeAssert.ok(names.includes("RA-Code-0.1.16-arm64.dmg.blockmap"));
    NodeAssert.ok(!names.includes("SHA256SUMS") && !names.includes("SHA256SUMS.sig"));
    NodeFS.writeFileSync(NodePath.join(out, "SHA256SUMS.sig"), "sig");
    NodeAssert.doesNotThrow(() => verifyRelease({ ...options, stage: "complete" }));
    NodeFS.appendFileSync(NodePath.join(out, "t3-cli-linux-x64.tar.gz"), "x");
    NodeAssert.throws(() => verifyRelease({ ...options, stage: "complete" }), /isn't a copy of/);
  },
);

NodeTest.test("refuses a nightly channel for the On-Prem edition and malformed versions", () => {
  const root = downloaded();
  NodeAssert.throws(() => assemble(root, { channel: "nightly" }), /--channel must be stable/);
  NodeAssert.throws(
    () => assemble(root, { version: "0.1.16-nightly.20261212.03" }),
    /isn't a stable/,
  );
  NodeAssert.throws(
    () => assemble(root, { channel: "stable", version: "0.1.16-rc.1" }),
    /isn't a stable/,
  );
});
