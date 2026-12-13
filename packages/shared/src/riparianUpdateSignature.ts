/**
 * Verifies RA Code's Riparian-hosted updates over raw bytes, before decoding or parsing: Ed25519
 * desktop manifests bound to app, edition and file name, and ECDSA P-256 `SHA256SUMS` signatures in
 * V2's `internal/releasekeys` format. Both fail closed without a trusted key.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no Ed25519 or ECDSA verify.
import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";
import { isScalar, parseDocument, visit } from "yaml";

import {
  type CliArchivePlatformKey,
  cliArchiveFileName,
  type CliReleaseChannel,
  cliReleaseChannelOf,
  parseChecksums,
} from "./cliRelease.ts";
import { getRiparianEditionIdentity, type RiparianEdition } from "./riparianEdition.ts";
import { compareSemverVersions } from "./semver.ts";

const UPDATE_SIGNATURE_DOMAIN = "riparian-racode-update-v1\n";
const UPDATE_SIGNATURE_VERSION = "v1";
export const MAX_SIGNATURE_BYTES = 4096;
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_CHECKSUMS_BYTES = 1024 * 1024;

const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const SHA512_BYTES = 64;
// RFC 8410 SubjectPublicKeyInfo DER header for Ed25519 (OID 1.3.101.112).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const CANONICAL_PUBKEY_B64 = /^[A-Za-z0-9+/]{43}=$/u;
const CANONICAL_SIG_B64 = /^[A-Za-z0-9+/]{86}==$/u;
const KEY_ID = /^[A-Za-z0-9_-]{16}$/u;
const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

export class UpdateVerificationError extends Schema.TaggedError<UpdateVerificationError>()(
  "UpdateVerificationError",
  { message: Schema.String },
) {}

const fail = (message: string): never => {
  throw new UpdateVerificationError({ message });
};

const toBuffer = (bytes: Uint8Array) =>
  Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const decodeUtf8 = (bytes: Uint8Array, label: string) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail(`${label} is not valid UTF-8.`);
  }
};

export interface UpdatePublicKey {
  /** Unpadded base64url of the first 12 bytes of SHA-256 of the raw key, as V2's license keys. */
  readonly kid: string;
  readonly base64: string;
  readonly keyObject: NodeCrypto.KeyObject;
}

export function ed25519KeyId(raw: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(raw).digest().subarray(0, 12).toString("base64url");
}

function parseUpdatePublicKey(encoded: string, label = "update public key"): UpdatePublicKey {
  const base64 = encoded.trim();
  if (!CANONICAL_PUBKEY_B64.test(base64)) fail(`${label} is not a base64 Ed25519 public key.`);
  const raw = Buffer.from(base64, "base64");
  if (raw.length !== ED25519_PUBLIC_KEY_BYTES || raw.toString("base64") !== base64) {
    fail(`${label} is not a canonical 32-byte Ed25519 public key.`);
  }
  let keyObject: NodeCrypto.KeyObject;
  try {
    keyObject = NodeCrypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
  } catch {
    return fail(`${label} is not a valid Ed25519 public key.`);
  }
  return { kid: ed25519KeyId(raw), base64, keyObject };
}

const keyFileLines = (text: string) =>
  text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

/** A `.pub` key set: one base64 raw Ed25519 key per line, `#` comments ignored. Empty is `[]`. */
export function parseUpdatePublicKeySet(text: string, source = "key set"): UpdatePublicKey[] {
  return parseUpdatePublicKeyList(keyFileLines(text), source);
}

export function parseUpdatePublicKeyList(
  entries: ReadonlyArray<string>,
  source = "update public keys",
): UpdatePublicKey[] {
  const keys: UpdatePublicKey[] = [];
  for (const [index, entry] of entries.entries()) {
    const key = parseUpdatePublicKey(entry, `entry ${index + 1} of ${source}`);
    if (keys.some((existing) => existing.kid === key.kid))
      fail(`${source} lists ${key.kid} twice.`);
    keys.push(key);
  }
  return keys;
}

/** The bytes a manifest signature covers. Binding app, edition and file name stops a Riparian
 * Desktop manifest, the other edition's manifest, or another platform's manifest being replayed. */
export function buildManifestSignaturePayload(
  edition: RiparianEdition,
  channelFile: string,
  rawManifest: Uint8Array,
): Buffer {
  if (edition !== "cloud" && edition !== "onprem") fail(`Unknown RA Code edition ${edition}.`);
  if (!channelFile || /[\r\n/\\\u0000]/u.test(channelFile)) {
    fail(`Invalid update manifest name ${JSON.stringify(channelFile)}.`);
  }
  return Buffer.concat([
    Buffer.from(`${UPDATE_SIGNATURE_DOMAIN}${edition}\n${channelFile}\n`, "utf8"),
    toBuffer(rawManifest),
  ]);
}

/** Parses a detached `v1 <kid> <base64-sig>` line. */
function parseManifestSignature(rawSignature: Uint8Array): {
  readonly kid: string;
  readonly signature: Buffer;
} {
  if (rawSignature.byteLength === 0) fail("The update manifest signature is empty.");
  if (rawSignature.byteLength > MAX_SIGNATURE_BYTES) {
    fail(`The update manifest signature exceeds ${MAX_SIGNATURE_BYTES} bytes.`);
  }
  const text = decodeUtf8(rawSignature, "The update manifest signature");
  const line = text.endsWith("\r\n") ? text.slice(0, -2) : text.replace(/\n$/u, "");
  const parts = line.split(" ");
  if (/[\r\n]/u.test(line) || parts.length !== 3) {
    fail('The update manifest signature must be one "v1 <kid> <base64-sig>" line.');
  }
  const [version, kid = "", signatureBase64 = ""] = parts;
  if (version !== UPDATE_SIGNATURE_VERSION) fail(`Unsupported signature version ${version}.`);
  if (!KEY_ID.test(kid)) fail("The update manifest signature names an invalid key.");
  const signature = Buffer.from(signatureBase64, "base64");
  if (
    !CANONICAL_SIG_B64.test(signatureBase64) ||
    signature.length !== ED25519_SIGNATURE_BYTES ||
    signature.toString("base64") !== signatureBase64
  ) {
    fail("The update manifest signature is not a canonical Ed25519 signature.");
  }
  return { kid, signature };
}

/** Verifies a manifest's detached signature over its raw bytes, before they are decoded. */
function verifyUpdateManifestSignature(input: {
  readonly edition: RiparianEdition;
  readonly channelFile: string;
  readonly rawManifest: Uint8Array;
  readonly rawSignature: Uint8Array;
  readonly trustedKeys: ReadonlyArray<UpdatePublicKey>;
}): { readonly kid: string } {
  if (input.trustedKeys.length === 0) {
    fail("This build has no update signing key, so it can't verify updates.");
  }
  if (input.rawManifest.byteLength === 0) fail(`${input.channelFile} is empty.`);
  if (input.rawManifest.byteLength > MAX_MANIFEST_BYTES) {
    fail(`${input.channelFile} exceeds ${MAX_MANIFEST_BYTES} bytes.`);
  }
  const { kid, signature } = parseManifestSignature(input.rawSignature);
  const key = input.trustedKeys.find((candidate) => candidate.kid === kid);
  if (!key) return fail(`${input.channelFile} is signed by an untrusted key (${kid}).`);
  const payload = buildManifestSignaturePayload(
    input.edition,
    input.channelFile,
    input.rawManifest,
  );
  if (!NodeCrypto.verify(null, payload, key.keyObject, signature)) {
    fail(`The signature on ${input.channelFile} is not valid for RA Code ${input.edition}.`);
  }
  return { kid };
}

export interface SignedUpdateFile {
  readonly url: string;
  readonly sha512: string;
  readonly size?: number;
  readonly [key: string]: unknown;
}

export interface SignedUpdateInfo {
  readonly version: string;
  readonly files: ReadonlyArray<SignedUpdateFile>;
  readonly path?: string;
  readonly sha512?: string;
  readonly releaseDate?: string;
  /** The highest database migration this release's server runs, for track-switch checks. */
  readonly databaseMigration?: number;
  readonly [key: string]: unknown;
}

function isCanonicalSha512Base64(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_SIG_B64.test(value)) return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === SHA512_BYTES && decoded.toString("base64") === value;
}

/** A plain file name in the feed's own folder, named for this edition. */
function assertEditionFileName(name: unknown, edition: RiparianEdition, label: string): string {
  if (typeof name !== "string" || !name) return fail(`${label} has no file name.`);
  if (/[/\\?#%:\u0000-\u001f]/u.test(name) || name.startsWith(".") || name.includes("..")) {
    fail(`${label} (${JSON.stringify(name)}) is not a file in the update feed's folder.`);
  }
  const prefix = `${getRiparianEditionIdentity(edition).artifactPrefix}-`;
  const onPremPrefix = `${getRiparianEditionIdentity("onprem").artifactPrefix}-`;
  const named =
    edition === "onprem"
      ? name.startsWith(prefix)
      : name.startsWith(prefix) && !name.startsWith(onPremPrefix);
  if (!named) fail(`${label} (${name}) is not an RA Code ${edition} build.`);
  return name;
}

/** Validates a verified manifest's parsed content against the running app and requested track. */
function validateSignedUpdateInfo(
  info: unknown,
  edition: RiparianEdition,
  expectedChannel: "latest" | "nightly",
): SignedUpdateInfo {
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    return fail("The signed update manifest is not a mapping.");
  }
  const candidate = info as Record<string, unknown>;
  const version = candidate.version;
  if (typeof version !== "string" || !EXACT_SEMVER.test(version)) {
    fail("The signed update manifest has no exact version.");
  }
  const versionChannel = cliReleaseChannelOf(version as string);
  const wanted: CliReleaseChannel = expectedChannel === "nightly" ? "nightly" : "stable";
  if (edition === "onprem" && expectedChannel !== "latest") {
    fail("RA Code On-Prem updates only from the Stable channel.");
  }
  if (versionChannel !== wanted) {
    fail(`The signed update manifest offers ${version}, which is not a ${wanted} build.`);
  }
  const migration = candidate.databaseMigration;
  if (
    migration !== undefined &&
    (typeof migration !== "number" || !Number.isSafeInteger(migration) || migration <= 0)
  ) {
    fail("The signed update manifest's databaseMigration is not a positive integer.");
  }
  const files = candidate.files;
  if (!Array.isArray(files) || files.length === 0)
    fail("The signed update manifest lists no files.");
  for (const [index, file] of (files as unknown[]).entries()) {
    if (!file || typeof file !== "object") fail(`files[${index}] is not a mapping.`);
    const entry = file as Record<string, unknown>;
    assertEditionFileName(entry.url, edition, `files[${index}]`);
    if (!isCanonicalSha512Base64(entry.sha512)) {
      fail(`files[${index}] has no canonical 64-byte base64 sha512.`);
    }
  }
  if (candidate.path !== undefined) assertEditionFileName(candidate.path, edition, "path");
  return candidate as unknown as SignedUpdateInfo;
}

/** Parses verified manifest bytes as plain YAML: core schema, no merge keys, anchors, aliases or tags. */
function parseVerifiedUpdateManifest(rawManifest: Uint8Array, channelFile: string): unknown {
  if (rawManifest.byteLength > MAX_MANIFEST_BYTES) {
    fail(`${channelFile} exceeds ${MAX_MANIFEST_BYTES} bytes.`);
  }
  const text = decodeUtf8(rawManifest, channelFile);
  try {
    const document = parseDocument(text, {
      schema: "core",
      merge: false,
      uniqueKeys: true,
      strict: true,
    });
    const [parseError] = document.errors;
    if (parseError !== undefined) throw parseError;
    visit(document, {
      // `merge: false` reads `<<` as a plain key, but electron-updater's parser merges it.
      Pair(_key, pair) {
        if (isScalar(pair.key) && pair.key.value === "<<") {
          throw new Error("it uses a YAML merge key.");
        }
      },
      Node(_key, node) {
        if ("anchor" in node && node.anchor) throw new Error("it uses a YAML anchor.");
        if (node.tag) throw new Error("it uses an explicit YAML tag.");
      },
    });
    return document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return fail(
      `${channelFile} is not valid update YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Verifies, parses and validates a manifest in that order. */
export function readSignedUpdateManifest(input: {
  readonly edition: RiparianEdition;
  readonly channelFile: string;
  readonly expectedChannel: "latest" | "nightly";
  readonly rawManifest: Uint8Array;
  readonly rawSignature: Uint8Array;
  readonly trustedKeys: ReadonlyArray<UpdatePublicKey>;
}): SignedUpdateInfo {
  verifyUpdateManifestSignature(input);
  return validateSignedUpdateInfo(
    parseVerifiedUpdateManifest(input.rawManifest, input.channelFile),
    input.edition,
    input.expectedChannel,
  );
}

export interface ReleasePublicKey {
  readonly pem: string;
  readonly keyObject: NodeCrypto.KeyObject;
}

const PEM_BLOCK = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/gu;

function parseReleasePublicKey(pem: string, label = "release public key"): ReleasePublicKey {
  const trimmed = pem.trim();
  if (/PRIVATE KEY/u.test(trimmed))
    fail(`${label} is a private key. Only public keys belong here.`);
  if (!/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----$/u.test(trimmed)) {
    fail(`${label} is not a PEM public key.`);
  }
  let keyObject: NodeCrypto.KeyObject;
  try {
    keyObject = NodeCrypto.createPublicKey({ key: trimmed, format: "pem" });
  } catch {
    return fail(`${label} is not a valid public key.`);
  }
  if (
    keyObject.asymmetricKeyType !== "ec" ||
    keyObject.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    fail(`${label} is not an ECDSA P-256 key.`);
  }
  return { pem: `${trimmed}\n`, keyObject };
}

/** A `.pub` file of SPKI PEM P-256 keys, `#` comments outside the blocks ignored. Empty is `[]`. */
export function parseReleasePublicKeySet(text: string, source = "key set"): ReleasePublicKey[] {
  if (/PRIVATE KEY/u.test(text))
    fail(`${source} holds a private key. Only public keys belong here.`);
  const blocks = text.match(PEM_BLOCK) ?? [];
  const outside = text.replace(PEM_BLOCK, "");
  if (keyFileLines(outside).length > 0) fail(`${source} has text outside its PEM blocks.`);
  return parseReleasePublicKeyList(blocks, source);
}

export function parseReleasePublicKeyList(
  pems: ReadonlyArray<string>,
  source = "release public keys",
): ReleasePublicKey[] {
  const keys: ReleasePublicKey[] = [];
  for (const [index, pem] of pems.entries()) {
    const key = parseReleasePublicKey(pem, `key ${index + 1} of ${source}`);
    if (keys.some((existing) => existing.pem === key.pem)) fail(`${source} lists a key twice.`);
    keys.push(key);
  }
  return keys;
}

/** Decodes a `SHA256SUMS.sig`: base64 of an ASN.1 DER ECDSA signature, line breaks allowed. */
function decodeChecksumsSignature(rawSignature: Uint8Array): Buffer {
  if (rawSignature.byteLength === 0) fail("SHA256SUMS.sig is empty.");
  if (rawSignature.byteLength > MAX_SIGNATURE_BYTES) {
    fail(`SHA256SUMS.sig exceeds ${MAX_SIGNATURE_BYTES} bytes.`);
  }
  const base64 = decodeUtf8(rawSignature, "SHA256SUMS.sig").replace(/[\r\n ]/gu, "");
  const signature = Buffer.from(base64, "base64");
  if (
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(base64) ||
    signature.length === 0 ||
    signature.toString("base64") !== base64
  ) {
    fail("SHA256SUMS.sig is not base64.");
  }
  return signature;
}

/** Verifies `SHA256SUMS.sig` over the raw `SHA256SUMS` bytes with any trusted key. */
export function verifyChecksumsSignature(input: {
  readonly rawChecksums: Uint8Array;
  readonly rawSignature: Uint8Array;
  readonly trustedKeys: ReadonlyArray<ReleasePublicKey>;
}): void {
  if (input.trustedKeys.length === 0) {
    fail("This build has no release signing key, so it can't verify downloads.");
  }
  if (input.rawChecksums.byteLength === 0) fail("SHA256SUMS is empty.");
  if (input.rawChecksums.byteLength > MAX_CHECKSUMS_BYTES) {
    fail(`SHA256SUMS exceeds ${MAX_CHECKSUMS_BYTES} bytes.`);
  }
  const signature = decodeChecksumsSignature(input.rawSignature);
  const data = toBuffer(input.rawChecksums);
  const verified = input.trustedKeys.some((key) => {
    try {
      return NodeCrypto.verify(
        "sha256",
        data,
        { key: key.keyObject, dsaEncoding: "der" },
        signature,
      );
    } catch {
      return false;
    }
  });
  if (!verified) fail("SHA256SUMS.sig is not a valid signature from a trusted release key.");
}

/** Verifies and then parses `SHA256SUMS` into file name to lowercase SHA-256. */
export function readVerifiedChecksums(input: {
  readonly rawChecksums: Uint8Array;
  readonly rawSignature: Uint8Array;
  readonly trustedKeys: ReadonlyArray<ReleasePublicKey>;
}): ReadonlyMap<string, string> {
  verifyChecksumsSignature(input);
  return parseChecksums(decodeUtf8(input.rawChecksums, "SHA256SUMS"));
}

/** The newest exact version on `channel` with an archive for `platformKey` in verified checksums. */
export function resolveCliVersionFromChecksums(
  checksums: ReadonlyMap<string, string>,
  platformKey: CliArchivePlatformKey,
  channel: CliReleaseChannel,
): string | undefined {
  let newest: string | undefined;
  const suffix = cliArchiveFileName("", platformKey).slice("t3-".length);
  for (const name of checksums.keys()) {
    if (!name.startsWith("t3-") || !name.endsWith(suffix)) continue;
    const version = name.slice("t3-".length, -suffix.length);
    if (!EXACT_SEMVER.test(version) || cliArchiveFileName(version, platformKey) !== name) continue;
    if (cliReleaseChannelOf(version) !== channel) continue;
    if (newest === undefined || compareSemverVersions(version, newest) > 0) newest = version;
  }
  return newest;
}
