// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no key generation or signing.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  buildManifestSignaturePayload,
  ed25519KeyId,
  MAX_SIGNATURE_BYTES,
  parseReleasePublicKeySet,
  parseUpdatePublicKeySet,
  readSignedUpdateManifest,
  readVerifiedChecksums,
  resolveCliVersionFromChecksums,
  verifyChecksumsSignature,
} from "./riparianUpdateSignature.ts";

const sha512 = (text: string) => NodeCrypto.createHash("sha512").update(text).digest("base64");

function ed25519Signer() {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const kid = ed25519KeyId(raw);
  return {
    keys: parseUpdatePublicKeySet(`# test key\n${raw.toString("base64")}\n`),
    kid,
    sign: (payload: Buffer, signKid = kid) =>
      Buffer.from(
        `v1 ${signKid} ${NodeCrypto.sign(null, payload, privateKey).toString("base64")}\n`,
      ),
  };
}

function manifest(
  version: string,
  url: string,
  extra: Record<string, string | number> = {},
): Buffer {
  const lines = [
    `version: ${version}`,
    "files:",
    `  - url: ${url}`,
    `    sha512: ${sha512(url)}`,
    "    size: 100",
    `path: ${url}`,
    `sha512: ${sha512(url)}`,
    "releaseDate: '2026-12-11T00:00:00.000Z'",
    ...Object.entries(extra).map(([key, value]) => `${key}: ${value}`),
  ];
  return Buffer.from(`${lines.join("\n")}\n`);
}

describe("Ed25519 desktop manifests", () => {
  const signer = ed25519Signer();
  const read = (
    rawManifest: Buffer,
    rawSignature: Buffer,
    overrides: Partial<Parameters<typeof readSignedUpdateManifest>[0]> = {},
  ) =>
    readSignedUpdateManifest({
      edition: "cloud",
      channelFile: "latest-mac.yml",
      expectedChannel: "latest",
      rawManifest,
      rawSignature,
      trustedKeys: signer.keys,
      ...overrides,
    });
  const signFor = (edition: "cloud" | "onprem", channelFile: string, raw: Buffer) =>
    signer.sign(buildManifestSignaturePayload(edition, channelFile, raw));

  it("binds the signature to RA Code, the edition and the manifest name", () => {
    const payload = buildManifestSignaturePayload("onprem", "latest.yml", Buffer.from("x"));
    expect(payload.toString()).toBe("riparian-racode-update-v1\nonprem\nlatest.yml\nx");
  });

  it("accepts signed Cloud and On-Prem manifests, with and without databaseMigration", () => {
    const cloud = manifest("1.2.3", "RA-Code-1.2.3-arm64.zip", { databaseMigration: 42 });
    expect(read(cloud, signFor("cloud", "latest-mac.yml", cloud))).toMatchObject({
      version: "1.2.3",
      databaseMigration: 42,
    });
    const onprem = manifest("1.2.3", "RA-Code-On-Prem-1.2.3-x64.exe");
    const info = read(onprem, signFor("onprem", "latest.yml", onprem), {
      edition: "onprem",
      channelFile: "latest.yml",
    });
    expect(info.version).toBe("1.2.3");
    expect(info.databaseMigration).toBeUndefined();
    const nightly = manifest("1.2.4-nightly.20261211.7", "RA-Code-Nightly-x86_64.AppImage");
    expect(
      read(nightly, signFor("cloud", "latest-linux.yml", nightly), {
        channelFile: "latest-linux.yml",
        expectedChannel: "nightly",
      }).version,
    ).toBe("1.2.4-nightly.20261211.7");
  });

  it("fails closed before parsing when the bytes, key or signature are wrong", () => {
    const raw = manifest("1.2.3", "RA-Code-1.2.3-arm64.zip");
    const signature = signFor("cloud", "latest-mac.yml", raw);
    const tampered = Buffer.from(raw.toString().replace("1.2.3", "9.9.9"));
    expect(() => read(tampered, signature)).toThrow(/signature on latest-mac.yml is not valid/);
    expect(() => read(raw, signature, { trustedKeys: [] })).toThrow(/no update signing key/);
    expect(() => read(raw, signature, { trustedKeys: ed25519Signer().keys })).toThrow(
      /untrusted key/,
    );
    expect(() =>
      read(
        raw,
        signer.sign(buildManifestSignaturePayload("cloud", "latest-mac.yml", raw), "A".repeat(16)),
      ),
    ).toThrow(/untrusted key/);
    expect(() => read(raw, Buffer.alloc(0))).toThrow(/empty/);
    expect(() => read(raw, signature.subarray(0, 40))).toThrow(/canonical Ed25519/);
    expect(() => read(raw, Buffer.alloc(MAX_SIGNATURE_BYTES + 1, 0x61))).toThrow(/exceeds/);
    expect(() => read(raw, Buffer.concat([signature, Buffer.from("extra\n")]))).toThrow(/one/);
    expect(() => read(Buffer.alloc(1024 * 1024 + 1, 0x61), signature)).toThrow(/exceeds/);
  });

  it("refuses a manifest replayed across editions, apps or platforms", () => {
    const raw = manifest("1.2.3", "RA-Code-1.2.3-arm64.zip");
    expect(() => read(raw, signFor("onprem", "latest-mac.yml", raw))).toThrow(/not valid/);
    expect(() => read(raw, signFor("cloud", "latest.yml", raw))).toThrow(/not valid/);
    const desktopPayload = Buffer.concat([
      Buffer.from("riparian-desktop-update-v1\ncloud\nlatest-mac.yml\n"),
      raw,
    ]);
    expect(() => read(raw, signer.sign(desktopPayload))).toThrow(/not valid/);
  });

  it.each([
    [
      "an On-Prem file in a Cloud manifest",
      manifest("1.2.3", "RA-Code-On-Prem-1.2.3-arm64.zip"),
      "cloud",
      /not an RA Code cloud build/,
    ],
    [
      "a Cloud file in an On-Prem manifest",
      manifest("1.2.3", "RA-Code-1.2.3-arm64.zip"),
      "onprem",
      /not an RA Code onprem build/,
    ],
    [
      "upstream T3 Code files",
      manifest("1.2.3", "T3-Code-1.2.3-arm64.zip"),
      "cloud",
      /not an RA Code cloud build/,
    ],
    [
      "a path outside the feed folder",
      manifest("1.2.3", "../RA-Code-1.2.3-arm64.zip"),
      "cloud",
      /not a file in the update feed/,
    ],
    [
      "an absolute URL",
      manifest("1.2.3", "https://evil.example.com/RA-Code-1.2.3.zip"),
      "cloud",
      /not a file in the update feed/,
    ],
    [
      "a percent-encoded separator",
      manifest("1.2.3", "RA-Code-%2F1.2.3.zip"),
      "cloud",
      /not a file in the update feed/,
    ],
    [
      "a fractional databaseMigration",
      manifest("1.2.3", "RA-Code-1.2.3-arm64.zip", { databaseMigration: 4.5 }),
      "cloud",
      /databaseMigration/,
    ],
    [
      "a string databaseMigration",
      manifest("1.2.3", "RA-Code-1.2.3-arm64.zip", { databaseMigration: "'42'" }),
      "cloud",
      /databaseMigration/,
    ],
    [
      "a Nightly version on the Stable track",
      manifest("1.2.4-nightly.20261211.7", "RA-Code-1.2.4.zip"),
      "cloud",
      /not a stable build/,
    ],
    [
      "a Preview version",
      manifest("1.2.4-preview.20261211.7", "RA-Code-1.2.4.zip"),
      "cloud",
      /not a stable build/,
    ],
    ["a loose version", manifest("v1.2", "RA-Code-1.2.zip"), "cloud", /no exact version/],
  ] as const)("refuses %s", (_name, raw, edition, error) => {
    const channelFile = edition === "cloud" ? "latest-mac.yml" : "latest.yml";
    expect(() => read(raw, signFor(edition, channelFile, raw), { edition, channelFile })).toThrow(
      error,
    );
  });

  it("refuses a missing or malformed sha512 and YAML aliases, anchors and tags", () => {
    const missing = Buffer.from("version: 1.2.3\nfiles:\n  - url: RA-Code-1.2.3.zip\n");
    expect(() => read(missing, signFor("cloud", "latest-mac.yml", missing))).toThrow(/sha512/);
    const short = Buffer.from(
      "version: 1.2.3\nfiles:\n  - url: RA-Code-1.2.3.zip\n    sha512: abc=\n",
    );
    expect(() => read(short, signFor("cloud", "latest-mac.yml", short))).toThrow(/sha512/);
    const aliased = Buffer.from(
      `version: 1.2.3\nfile: &f\n  url: RA-Code-1.2.3.zip\n  sha512: ${sha512("x")}\nfiles:\n  - *f\n`,
    );
    expect(() => read(aliased, signFor("cloud", "latest-mac.yml", aliased))).toThrow(
      /not valid update YAML/,
    );
    for (const version of ["&v 1.2.3", "!!str 1.2.3"]) {
      const marked = Buffer.from(
        `version: ${version}\nfiles:\n  - url: RA-Code-1.2.3.zip\n    sha512: ${sha512("x")}\n`,
      );
      expect(() => read(marked, signFor("cloud", "latest-mac.yml", marked))).toThrow(
        /not valid update YAML: it uses an? (YAML anchor|explicit YAML tag)/,
      );
    }
    const file = `  - url: RA-Code-1.2.3.zip\n    sha512: ${sha512("x")}\n`;
    for (const merged of [
      `version: 1.2.3\n<<: {stagingPercentage: 10}\nfiles:\n${file}`,
      `version: 1.2.3\nfiles:\n${file}    "<<": {size: 1}\n`,
    ]) {
      const raw = Buffer.from(merged);
      expect(() => read(raw, signFor("cloud", "latest-mac.yml", raw))).toThrow(
        /not valid update YAML: it uses a YAML merge key/,
      );
    }
    const onpremNightly = manifest("1.2.3", "RA-Code-On-Prem-1.2.3.exe");
    expect(() =>
      read(onpremNightly, signFor("onprem", "latest.yml", onpremNightly), {
        edition: "onprem",
        channelFile: "latest.yml",
        expectedChannel: "nightly",
      }),
    ).toThrow(/Stable channel/);
  });
});

describe("ECDSA P-256 SHA256SUMS", () => {
  const pair = (curve: string) => NodeCrypto.generateKeyPairSync("ec", { namedCurve: curve });
  const pem = (key: NodeCrypto.KeyObject) => key.export({ format: "pem", type: "spki" }).toString();
  const { publicKey, privateKey } = pair("prime256v1");
  const keys = parseReleasePublicKeySet(`# stage release key\n${pem(publicKey)}`);
  const checksums = Buffer.from(
    [
      `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
      `${"b".repeat(64)}  t3-1.2.4-linux-x64.tar.gz`,
      `${"c".repeat(64)}  t3-1.3.0-nightly.20261211.2-linux-x64.tar.gz`,
      `${"d".repeat(64)}  t3-1.3.0-nightly.20261211.10-linux-x64.tar.gz`,
      `${"e".repeat(64)}  t3-9.9.9-darwin-arm64.tar.gz`,
      `${"f".repeat(64)}  t3-1.5.0-preview.20261211.1-linux-x64.tar.gz`,
      `${"0".repeat(64)}  t3-cli-linux-x64.tar.gz`,
      "",
    ].join("\n"),
  );
  const signature = Buffer.from(
    `${NodeCrypto.sign("sha256", checksums, privateKey).toString("base64")}\n`,
  );

  it("verifies and parses signed checksums", () => {
    const parsed = readVerifiedChecksums({
      rawChecksums: checksums,
      rawSignature: signature,
      trustedKeys: keys,
    });
    expect(parsed.get("t3-1.2.4-linux-x64.tar.gz")).toBe("b".repeat(64));
  });

  it("fails closed on tampering, bad encodings, wrong curves and no keys", () => {
    const verifyWith =
      (rawChecksums: Buffer, rawSignature: Buffer, trustedKeys = keys) =>
      () =>
        verifyChecksumsSignature({ rawChecksums, rawSignature, trustedKeys });
    expect(
      verifyWith(Buffer.from(checksums.toString().replace("aaaa", "abaa")), signature),
    ).toThrow(/not a valid signature/);
    expect(verifyWith(checksums, Buffer.from("not base64 !!"))).toThrow(/not base64/);
    expect(verifyWith(checksums, Buffer.from("AAAA"))).toThrow(/not a valid signature/);
    expect(verifyWith(checksums, Buffer.alloc(0))).toThrow(/empty/);
    expect(verifyWith(checksums, signature, [])).toThrow(/no release signing key/);
    expect(
      verifyWith(checksums, signature, parseReleasePublicKeySet(pem(pair("prime256v1").publicKey))),
    ).toThrow(/not a valid signature/);
    expect(() => parseReleasePublicKeySet(pem(pair("secp384r1").publicKey))).toThrow(/P-256/);
    expect(() =>
      parseReleasePublicKeySet(privateKey.export({ format: "pem", type: "pkcs8" }).toString()),
    ).toThrow(/private key/);
    expect(parseReleasePublicKeySet("# placeholder until RIP-238\n")).toEqual([]);
  });

  it("picks the newest exact version for the platform and channel", () => {
    const parsed = readVerifiedChecksums({
      rawChecksums: checksums,
      rawSignature: signature,
      trustedKeys: keys,
    });
    expect(resolveCliVersionFromChecksums(parsed, "linux-x64", "stable")).toBe("1.2.4");
    expect(resolveCliVersionFromChecksums(parsed, "linux-x64", "nightly")).toBe(
      "1.3.0-nightly.20261211.10",
    );
    expect(resolveCliVersionFromChecksums(parsed, "darwin-arm64", "stable")).toBe("9.9.9");
    expect(resolveCliVersionFromChecksums(parsed, "win32-x64", "stable")).toBeUndefined();
  });
});
