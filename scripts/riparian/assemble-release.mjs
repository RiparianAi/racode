#!/usr/bin/env node
// Builds and checks RA Code's flat release folder (Riparian V2 ADR-0115) from the four platform
// builds, treating them as data: it only reads, hashes and lists them, with Node, `tar` and `unzip`.
// Usage: assemble-release.mjs <assemble|verify|checksums> --edition <e> --channel <c> --version <v>
//   (--downloaded <dir> --out <dir> | --dir <dir>) [--stage <s>] [--database-migration <n>]

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const REQUIRED_MANIFESTS = Object.freeze([
  "latest.yml",
  "latest-mac.yml",
  "latest-linux.yml",
  "latest-linux-arm64.yml",
]);

/** Each required platform build: its artifacts, the manifest it writes, and its CLI archive. */
export const PLATFORM_BUILDS = Object.freeze([
  {
    desktop: "desktop-mac-arm64",
    cli: "cli-mac-arm64",
    manifest: "latest-mac.yml",
    builtManifest: "latest-mac.yml",
    cliKey: "darwin-arm64",
    cliExt: "tar.gz",
  },
  {
    desktop: "desktop-linux-x64",
    cli: "cli-linux-x64",
    manifest: "latest-linux.yml",
    builtManifest: "latest-linux.yml",
    cliKey: "linux-x64",
    cliExt: "tar.gz",
  },
  {
    desktop: "desktop-linux-arm64",
    cli: "cli-linux-arm64",
    manifest: "latest-linux-arm64.yml",
    builtManifest: "latest-linux-arm64.yml",
    cliKey: "linux-arm64",
    cliExt: "tar.gz",
  },
  {
    desktop: "desktop-win-x64",
    cli: "cli-win-x64",
    manifest: "latest.yml",
    builtManifest: "latest-win-x64.yml",
    cliKey: "win32-x64",
    cliExt: "zip",
  },
]);

const ARTIFACT_PREFIX = { cloud: "RA-Code-", onprem: "RA-Code-On-Prem-" };
const EDITION_STAMP = "riparian-edition.json";
const STAGES = new Set(["unsigned", "manifest-signed", "complete"]);
const NUM = "(?:0|[1-9]\\d{0,8})";
const STABLE_VERSION = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}$`, "u");
const NIGHTLY_VERSION = new RegExp(
  `^${NUM}\\.${NUM}\\.${NUM}-nightly\\.2\\d{3}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\.[1-9]\\d{0,9}$`,
  "u",
);
const SAFE_NAME = /^[A-Za-z0-9_+][A-Za-z0-9._+-]*$/u;
const CANONICAL_SHA512 = /^[A-Za-z0-9+/]{86}==$/u;

export class ReleaseError extends Error {}
const fail = (message) => {
  throw new ReleaseError(message);
};

export const cliArchiveName = (version, build) => `t3-${version}-${build.cliKey}.${build.cliExt}`;
export const cliAliasName = (build) => `t3-cli-${build.cliKey}.${build.cliExt}`;

function checkOptions({ edition, channel, version }) {
  if (!(edition in ARTIFACT_PREFIX)) fail(`--edition must be cloud or onprem, not ${edition}.`);
  if (channel === "nightly") {
    if (edition !== "cloud") fail("Only the Cloud edition has a nightly channel.");
    if (!NIGHTLY_VERSION.test(version))
      fail(`${version} isn't a nightly X.Y.Z-nightly.YYYYMMDD.N.`);
  } else if (channel === "stable") {
    if (!STABLE_VERSION.test(version)) fail(`${version} isn't a stable X.Y.Z version.`);
  } else {
    fail(`--channel must be nightly or stable, not ${channel}.`);
  }
}

/** Lists a folder's entries, refusing anything but plainly named regular files. */
function listRegularFiles(dir) {
  const stat = NodeFS.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) fail(`${dir} isn't a folder.`);
  return NodeFS.readdirSync(dir)
    .map((name) => {
      if (name.startsWith(".")) fail(`${dir} holds a dot file (${name}).`);
      if (!SAFE_NAME.test(name))
        fail(`${dir} holds a file with an unsafe name: ${JSON.stringify(name)}.`);
      if (!NodeFS.lstatSync(NodePath.join(dir, name)).isFile()) {
        fail(`${dir}/${name} isn't a regular file (no symlinks or folders).`);
      }
      return name;
    })
    .toSorted();
}

const sha = (algorithm, path, encoding) =>
  NodeCrypto.createHash(algorithm).update(NodeFS.readFileSync(path)).digest(encoding);

function decodeScalar(raw, where) {
  if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/u.test(raw)) fail(`${where} has a malformed quoted value.`);
    return raw.slice(1, -1).replaceAll("''", "'");
  }
  if (raw.startsWith('"')) {
    try {
      const value = JSON.parse(raw);
      if (typeof value === "string") return value;
    } catch {}
    return fail(`${where} has a malformed quoted value.`);
  }
  if (raw === "" || /^[&*!|>{}[\]%@`#,?]/u.test(raw) || / #|: /u.test(raw)) {
    fail(`${where} has a value this release check doesn't read: ${JSON.stringify(raw)}.`);
  }
  if (/^-?(?:0|[1-9]\d*)$/u.test(raw)) return Number(raw);
  if (raw === "true" || raw === "false") return raw === "true";
  return raw;
}

/**
 * Parses the plain subset of YAML electron-builder writes for `latest*.yml`: top-level scalars
 * and one `files` list of flat mappings. Anything else fails, so the release check never guesses.
 */
export function parseUpdateManifest(text, name) {
  const info = {};
  let files;
  let entry;
  for (const [index, line] of text.split("\n").entries()) {
    const where = `${name} line ${index + 1}`;
    if (line === "") continue;
    if (/\r|\t/u.test(line)) fail(`${where} has a tab or carriage return.`);
    let match;
    if ((match = /^([A-Za-z][A-Za-z0-9]*):(?: (.*))?$/u.exec(line))) {
      const [, key, raw] = match;
      if (key in info) fail(`${where} repeats ${key}.`);
      entry = undefined;
      if (key === "files") {
        if (raw !== undefined) fail(`${where}: files must be a list.`);
        files = [];
        info.files = files;
      } else {
        if (raw === undefined) fail(`${where}: ${key} has no value.`);
        info[key] = decodeScalar(raw, where);
      }
    } else if ((match = /^ {2}- ([A-Za-z][A-Za-z0-9]*): (.*)$/u.exec(line)) && files) {
      entry = { [match[1]]: decodeScalar(match[2], where) };
      files.push(entry);
    } else if ((match = /^ {4}([A-Za-z][A-Za-z0-9]*): (.*)$/u.exec(line)) && entry) {
      if (match[1] in entry) fail(`${where} repeats ${match[1]}.`);
      entry[match[1]] = decodeScalar(match[2], where);
    } else {
      fail(`${where} isn't in the form electron-builder writes: ${JSON.stringify(line)}.`);
    }
  }
  return info;
}

function run(command, args) {
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    fail(`${command} ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout;
}

/** Checks a CLI archive holds `<stem>/riparian-edition.json` and `<stem>/client/...`, both `edition`. */
export function checkCliArchiveEdition(path, stem, edition) {
  const zip = path.endsWith(".zip");
  const members = run(zip ? "unzip" : "tar", zip ? ["-Z1", path] : ["-tzf", path])
    .split("\n")
    .filter(Boolean);
  for (const member of members) {
    const segments = member.replace(/\/$/u, "").split("/");
    if (member.startsWith("/") || segments.includes("..") || segments[0] !== stem) {
      fail(`${NodePath.basename(path)} holds ${JSON.stringify(member)}, outside ${stem}/.`);
    }
  }
  for (const member of [`${stem}/${EDITION_STAMP}`, `${stem}/client/${EDITION_STAMP}`]) {
    if (!members.includes(member)) fail(`${NodePath.basename(path)} has no ${member}.`);
    const text = run(zip ? "unzip" : "tar", zip ? ["-p", path, member] : ["-xzOf", path, member]);
    let found;
    try {
      found = JSON.parse(text).edition;
    } catch {}
    if (found !== edition) {
      fail(`${NodePath.basename(path)}'s ${member} names ${String(found)}, not ${edition}.`);
    }
  }
}

/**
 * Checks an assembled release folder. `unsigned` holds no signatures, `manifest-signed` adds the
 * four `latest*.yml.sig`, and `complete` adds `SHA256SUMS` and `SHA256SUMS.sig` too.
 */
export function verifyRelease({ dir, edition, channel, version, stage, databaseMigration }) {
  checkOptions({ edition, channel, version });
  if (!STAGES.has(stage)) fail(`--stage must be unsigned, manifest-signed or complete.`);
  const names = listRegularFiles(dir);
  const present = new Set(names);
  const prefix = ARTIFACT_PREFIX[edition];
  const sigs = REQUIRED_MANIFESTS.map((name) => `${name}.sig`);
  const accounted = new Set();

  for (const name of REQUIRED_MANIFESTS) {
    if (!present.has(name)) fail(`The release has no ${name}.`);
    accounted.add(name);
  }
  for (const name of sigs) {
    if (stage === "unsigned" && present.has(name)) fail(`The release already holds ${name}.`);
    if (stage !== "unsigned" && !present.has(name)) fail(`The release has no ${name}.`);
    accounted.add(name);
  }
  for (const name of ["SHA256SUMS", "SHA256SUMS.sig"]) {
    if (stage !== "complete" && present.has(name)) fail(`The release already holds ${name}.`);
    if (stage === "complete" && !present.has(name)) fail(`The release has no ${name}.`);
    accounted.add(name);
  }

  for (const build of PLATFORM_BUILDS) {
    const archive = cliArchiveName(version, build);
    const alias = cliAliasName(build);
    for (const name of [archive, alias]) {
      if (!present.has(name)) fail(`The release has no ${name}.`);
      accounted.add(name);
    }
    if (
      !NodeFS.readFileSync(NodePath.join(dir, archive)).equals(
        NodeFS.readFileSync(NodePath.join(dir, alias)),
      )
    ) {
      fail(`${alias} isn't a copy of ${archive}.`);
    }
    checkCliArchiveEdition(
      NodePath.join(dir, archive),
      archive.slice(0, -(build.cliExt.length + 1)),
      edition,
    );
  }

  for (const name of names) {
    if (accounted.has(name)) continue;
    if (/\.ya?ml$/u.test(name) || name.endsWith(".sig"))
      fail(`The release holds an unexpected ${name}.`);
    if (/^install\./u.test(name))
      fail(`The release holds ${name}; servers generate install scripts.`);
    if (name.startsWith("t3-")) fail(`The release holds an unexpected CLI file ${name}.`);
    if (name.endsWith(".blockmap")) {
      if (!present.has(name.slice(0, -".blockmap".length)))
        fail(`${name} has no installer beside it.`);
    }
    if (
      !name.startsWith(prefix) ||
      (edition === "cloud" && name.startsWith(ARTIFACT_PREFIX.onprem))
    ) {
      fail(`${name} isn't an RA Code ${edition} artifact (want ${prefix}*).`);
    }
    if (channel === "stable" && name.startsWith(`${prefix}Nightly-`)) {
      fail(`${name} is a nightly build in a stable release.`);
    }
  }

  const migrations = new Set();
  for (const manifestName of REQUIRED_MANIFESTS) {
    const info = parseUpdateManifest(
      NodeFS.readFileSync(NodePath.join(dir, manifestName), "utf8"),
      manifestName,
    );
    if (info.version !== version)
      fail(`${manifestName} names version ${String(info.version)}, not ${version}.`);
    if (!Number.isSafeInteger(info.databaseMigration) || info.databaseMigration <= 0) {
      fail(`${manifestName} has no positive databaseMigration.`);
    }
    if (databaseMigration !== undefined && info.databaseMigration !== databaseMigration) {
      fail(
        `${manifestName}'s databaseMigration is ${info.databaseMigration}, not ${databaseMigration}.`,
      );
    }
    migrations.add(info.databaseMigration);
    if (!Array.isArray(info.files) || info.files.length === 0)
      fail(`${manifestName} lists no files.`);
    const referenced = info.files.map((file) => ({ url: file.url, sha512: file.sha512 }));
    if (info.path !== undefined || info.sha512 !== undefined) {
      referenced.push({ url: info.path, sha512: info.sha512 });
    }
    for (const { url, sha512 } of referenced) {
      if (
        typeof url !== "string" ||
        !SAFE_NAME.test(url) ||
        !present.has(url) ||
        accounted.has(url)
      ) {
        fail(
          `${manifestName} names ${JSON.stringify(url)}, which isn't an installer in the release.`,
        );
      }
      if (typeof sha512 !== "string" || !CANONICAL_SHA512.test(sha512)) {
        fail(`${manifestName} gives ${url} no canonical sha512.`);
      }
      if (sha("sha512", NodePath.join(dir, url), "base64") !== sha512) {
        fail(`${url} doesn't match the sha512 ${manifestName} gives it.`);
      }
    }
  }
  if (migrations.size !== 1)
    fail(`The manifests disagree on databaseMigration (${[...migrations].join(", ")}).`);

  if (stage === "complete") {
    const listed = parseChecksums(NodeFS.readFileSync(NodePath.join(dir, "SHA256SUMS"), "utf8"));
    const expected = names.filter((name) => name !== "SHA256SUMS" && name !== "SHA256SUMS.sig");
    if ([...listed.keys()].toSorted().join("\n") !== expected.join("\n")) {
      fail("SHA256SUMS doesn't list the release's files 1-to-1.");
    }
    for (const [name, hash] of listed) {
      if (sha("sha256", NodePath.join(dir, name), "hex") !== hash)
        fail(`${name} doesn't match SHA256SUMS.`);
    }
  }
  return { files: names, databaseMigration: [...migrations][0] };
}

/** Parses `<sha256>  <name>` lines, refusing anything else and any name listed twice. */
export function parseChecksums(text) {
  const listed = new Map();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const match = /^([0-9a-f]{64}) {2}(\S+)$/u.exec(line);
    if (!match || !SAFE_NAME.test(match[2]))
      fail(`SHA256SUMS has a malformed line: ${JSON.stringify(line)}.`);
    if (listed.has(match[2])) fail(`SHA256SUMS lists ${match[2]} twice.`);
    listed.set(match[2], match[1]);
  }
  if (listed.size === 0) fail("SHA256SUMS lists no files.");
  return listed;
}

/** Writes `SHA256SUMS` over a manifest-signed release, so it covers the `.yml.sig` sidecars too. */
export function writeChecksums(options) {
  const { files } = verifyRelease({ ...options, stage: "manifest-signed" });
  const text = files
    .map((name) => `${sha("sha256", NodePath.join(options.dir, name), "hex")}  ${name}\n`)
    .join("");
  NodeFS.writeFileSync(NodePath.join(options.dir, "SHA256SUMS"), text);
  return text;
}

/** Collects the downloaded platform artifacts into `out` and checks the result. */
export function assembleRelease({ downloaded, out, edition, channel, version, databaseMigration }) {
  checkOptions({ edition, channel, version });
  const artifactDirs = NodeFS.readdirSync(downloaded).filter((name) =>
    /^(?:desktop|cli)-/u.test(name),
  );
  const known = new Set(PLATFORM_BUILDS.flatMap((build) => [build.desktop, build.cli]));
  for (const name of artifactDirs) {
    if (!known.has(name)) fail(`Unexpected build artifact ${name}.`);
  }
  NodeFS.mkdirSync(out, { recursive: true });
  if (NodeFS.readdirSync(out).length > 0) fail(`${out} isn't empty.`);
  const copied = new Set();
  const copy = (from, name) => {
    if (copied.has(name)) fail(`Two build artifacts hold ${name}.`);
    copied.add(name);
    NodeFS.copyFileSync(from, NodePath.join(out, name), NodeFS.constants.COPYFILE_EXCL);
  };

  for (const build of PLATFORM_BUILDS) {
    const desktopDir = NodePath.join(downloaded, build.desktop);
    if (!NodeFS.existsSync(desktopDir)) fail(`The ${build.desktop} build artifact is missing.`);
    for (const name of listRegularFiles(desktopDir)) {
      if (name === "builder-debug.yml") continue;
      if (name === build.builtManifest) {
        copy(NodePath.join(desktopDir, name), build.manifest);
      } else if (/\.ya?ml$/u.test(name)) {
        fail(`${build.desktop} holds ${name}; it should write only ${build.builtManifest}.`);
      } else {
        copy(NodePath.join(desktopDir, name), name);
      }
    }
    if (!copied.has(build.manifest)) fail(`${build.desktop} has no ${build.builtManifest}.`);

    const cliDir = NodePath.join(downloaded, build.cli);
    if (!NodeFS.existsSync(cliDir)) fail(`The ${build.cli} build artifact is missing.`);
    const archive = cliArchiveName(version, build);
    const cliFiles = listRegularFiles(cliDir);
    if (cliFiles.length !== 1 || cliFiles[0] !== archive) {
      fail(`${build.cli} must hold only ${archive}, not ${cliFiles.join(", ") || "nothing"}.`);
    }
    copy(NodePath.join(cliDir, archive), archive);
    copy(NodePath.join(cliDir, archive), cliAliasName(build));
  }
  return verifyRelease({
    dir: out,
    edition,
    channel,
    version,
    stage: "unsigned",
    databaseMigration,
  });
}

const FLAGS = {
  assemble: ["downloaded", "out", "edition", "channel", "version", "database-migration"],
  verify: ["dir", "edition", "channel", "version", "stage", "database-migration"],
  checksums: ["dir", "edition", "channel", "version", "database-migration"],
};

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const allowed = FLAGS[command];
  if (!allowed) fail(`usage: assemble-release.mjs <assemble|verify|checksums> [options]`);
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]?.replace(/^--/u, "");
    const value = rest[index + 1];
    if (!rest[index]?.startsWith("--") || !allowed.includes(flag) || value === undefined) {
      fail(`Unknown or incomplete option ${JSON.stringify(rest[index])} for ${command}.`);
    }
    options[flag] = value;
  }
  for (const flag of allowed) {
    if (flag !== "database-migration" && !options[flag]) fail(`${command} needs --${flag}.`);
  }
  let databaseMigration;
  if (options["database-migration"] !== undefined) {
    databaseMigration = Number(options["database-migration"]);
    if (!/^[1-9]\d{0,8}$/u.test(options["database-migration"])) {
      fail("--database-migration must be a positive integer.");
    }
  }
  return { command, ...options, databaseMigration };
}

function main(argv) {
  const { command, ...options } = parseArgs(argv);
  if (command === "assemble") {
    const { files } = assembleRelease(options);
    console.log(`Assembled ${files.length} files in ${options.out}.`);
  } else if (command === "verify") {
    const { files } = verifyRelease(options);
    console.log(`Verified ${files.length} files in ${options.dir} (${options.stage}).`);
  } else {
    process.stdout.write(writeChecksums(options));
  }
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
