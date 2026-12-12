#!/usr/bin/env node
// Signs or verifies RA Code's four `latest*.yml` with Ed25519 as riparianUpdateSignature.ts checks
// them: `<manifest>.sig` is `v1 <kid> <base64>` over "riparian-racode-update-v1\n<edition>\n<name>\n".
// Usage: sign-update-manifests.mjs <sign|verify> --dir <dir> --edition <cloud|onprem> --keys <set.pub>
// `sign` reads the key from DESKTOP_UPDATE_SIGNING_KEY_PEM (never argv) and verifies what it wrote.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const UPDATE_SIGNATURE_DOMAIN = "riparian-racode-update-v1\n";
export const REQUIRED_MANIFESTS = Object.freeze([
  "latest.yml",
  "latest-mac.yml",
  "latest-linux.yml",
  "latest-linux-arm64.yml",
]);
const EDITIONS = new Set(["cloud", "onprem"]);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const CANONICAL_PUBKEY_B64 = /^[A-Za-z0-9+/]{43}=$/u;
const CANONICAL_SIG_B64 = /^[A-Za-z0-9+/]{86}==$/u;
const KEY_ID = /^[A-Za-z0-9_-]{16}$/u;
const MAX_SIGNATURE_BYTES = 4096;

export function keyId(rawPublicKey) {
  return NodeCrypto.createHash("sha256")
    .update(rawPublicKey)
    .digest()
    .subarray(0, 12)
    .toString("base64url");
}

function assertEdition(edition) {
  if (!EDITIONS.has(edition)) {
    throw new Error(`--edition must be "cloud" or "onprem", not ${JSON.stringify(edition)}.`);
  }
}

export function signingPayload(edition, manifestName, rawManifest) {
  assertEdition(edition);
  if (!REQUIRED_MANIFESTS.includes(manifestName)) {
    throw new Error(`${JSON.stringify(manifestName)} isn't an RA Code update manifest.`);
  }
  return Buffer.concat([
    Buffer.from(`${UPDATE_SIGNATURE_DOMAIN}${edition}\n${manifestName}\n`, "utf8"),
    rawManifest,
  ]);
}

/** Parses a key set: one canonical base64 raw Ed25519 key per line, `#` comments ignored. */
export function parseKeySet(text, source = "key set") {
  const keys = [];
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const raw = Buffer.from(line, "base64");
    if (!CANONICAL_PUBKEY_B64.test(line) || raw.length !== 32 || raw.toString("base64") !== line) {
      throw new Error(`Line ${index + 1} of ${source} isn't a canonical base64 Ed25519 key.`);
    }
    const kid = keyId(raw);
    if (keys.some((key) => key.kid === kid)) throw new Error(`${source} lists ${kid} twice.`);
    const keyObject = NodeCrypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
    keys.push({ kid, keyObject });
  }
  if (keys.length === 0) throw new Error(`${source} holds no Ed25519 key.`);
  return keys;
}

export function loadSigningKey(pem) {
  if (!pem?.trim()) throw new Error("DESKTOP_UPDATE_SIGNING_KEY_PEM is unset or empty.");
  let privateKey;
  try {
    privateKey = NodeCrypto.createPrivateKey(pem);
  } catch {
    throw new Error("DESKTOP_UPDATE_SIGNING_KEY_PEM isn't a PEM private key.");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("DESKTOP_UPDATE_SIGNING_KEY_PEM isn't an Ed25519 key.");
  }
  const spki = NodeCrypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, kid: keyId(spki.subarray(ED25519_SPKI_PREFIX.length)) };
}

export function signManifest({ edition, manifestName, rawManifest, signingKey }) {
  const signature = NodeCrypto.sign(
    null,
    signingPayload(edition, manifestName, rawManifest),
    signingKey.privateKey,
  );
  return `v1 ${signingKey.kid} ${signature.toString("base64")}\n`;
}

export function verifySidecar({ edition, manifestName, rawManifest, rawSidecar, trustedKeys }) {
  if (rawSidecar.length === 0 || rawSidecar.length > MAX_SIGNATURE_BYTES) {
    throw new Error(`${manifestName}.sig is empty or too large.`);
  }
  const text = rawSidecar.toString("utf8");
  if (!text.endsWith("\n") || /[\r]/u.test(text) || text.slice(0, -1).includes("\n")) {
    throw new Error(
      `${manifestName}.sig must be one "v1 <kid> <base64>" line ending in a newline.`,
    );
  }
  const parts = text.slice(0, -1).split(" ");
  const [version, kid = "", base64 = ""] = parts;
  if (
    parts.length !== 3 ||
    version !== "v1" ||
    !KEY_ID.test(kid) ||
    !CANONICAL_SIG_B64.test(base64)
  ) {
    throw new Error(`${manifestName}.sig isn't a "v1 <kid> <base64>" Ed25519 signature.`);
  }
  const key = trustedKeys.find((candidate) => candidate.kid === kid);
  if (!key) throw new Error(`${manifestName}.sig is signed by untrusted key ${kid}.`);
  const payload = signingPayload(edition, manifestName, rawManifest);
  if (!NodeCrypto.verify(null, payload, key.keyObject, Buffer.from(base64, "base64"))) {
    throw new Error(`${manifestName}.sig doesn't verify for RA Code ${edition}.`);
  }
  return kid;
}

function readRegularFile(path) {
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`${path} is missing or isn't a regular file.`);
  return NodeFS.readFileSync(path);
}

export function signDirectory({ dir, edition, keysText, keysSource, pem }) {
  assertEdition(edition);
  const trustedKeys = parseKeySet(keysText, keysSource);
  const signingKey = loadSigningKey(pem);
  if (!trustedKeys.some((key) => key.kid === signingKey.kid)) {
    throw new Error(`The signing key (${signingKey.kid}) isn't in ${keysSource}.`);
  }
  for (const manifestName of REQUIRED_MANIFESTS) {
    const rawManifest = readRegularFile(NodePath.join(dir, manifestName));
    const sidecar = signManifest({ edition, manifestName, rawManifest, signingKey });
    NodeFS.writeFileSync(NodePath.join(dir, `${manifestName}.sig`), sidecar);
  }
  return verifyDirectory({ dir, edition, keysText, keysSource });
}

export function verifyDirectory({ dir, edition, keysText, keysSource }) {
  assertEdition(edition);
  const trustedKeys = parseKeySet(keysText, keysSource);
  return REQUIRED_MANIFESTS.map((manifestName) => ({
    manifestName,
    kid: verifySidecar({
      edition,
      manifestName,
      rawManifest: readRegularFile(NodePath.join(dir, manifestName)),
      rawSidecar: readRegularFile(NodePath.join(dir, `${manifestName}.sig`)),
      trustedKeys,
    }),
  }));
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!["--dir", "--edition", "--keys"].includes(flag) || value === undefined) {
      throw new Error(`Unknown or incomplete option ${JSON.stringify(flag)}.`);
    }
    options[flag.slice(2)] = value;
  }
  if (!["sign", "verify"].includes(command) || !options.dir || !options.edition || !options.keys) {
    throw new Error(
      "usage: sign-update-manifests.mjs <sign|verify> --dir <dir> --edition <cloud|onprem> --keys <set.pub>",
    );
  }
  return { command, ...options };
}

function main(argv, env) {
  const { command, dir, edition, keys } = parseArgs(argv);
  const keysText = NodeFS.readFileSync(keys, "utf8");
  const results =
    command === "sign"
      ? signDirectory({
          dir,
          edition,
          keysText,
          keysSource: keys,
          pem: env.DESKTOP_UPDATE_SIGNING_KEY_PEM,
        })
      : verifyDirectory({ dir, edition, keysText, keysSource: keys });
  for (const { manifestName, kid } of results) {
    console.log(`${manifestName}.sig verifies for RA Code ${edition} with key ${kid}.`);
  }
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
