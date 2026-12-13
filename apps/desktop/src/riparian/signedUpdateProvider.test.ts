// oxlint-disable effecttsgo/node-builtin-import -- drives the provider against a real local HTTP server.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  buildManifestSignaturePayload,
  ed25519KeyId,
  parseUpdatePublicKeySet,
  type UpdatePublicKey,
} from "@t3tools/shared/riparianUpdateSignature";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { SignedGenericProvider, type SignedUpdateProviderOptions } from "./signedUpdateProvider.ts";

type DownloadOptions = Parameters<ElectronHttpExecutor["download"]>[2];
// electron-updater's own dependency, which apps/desktop does not declare.
const { CancellationToken } = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
)("builder-util-runtime") as {
  CancellationToken: new () => DownloadOptions["cancellationToken"];
};

const installer = Buffer.from("RA Code installer bytes");
const installerSha512 = NodeCrypto.createHash("sha512").update(installer).digest("base64");
const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
const rawPublicKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const kid = ed25519KeyId(rawPublicKey);
const keys = parseUpdatePublicKeySet(rawPublicKey.toString("base64"));

const manifest = (version: string, file = "RA-Code-1.2.4-arm64.zip", extra = "") =>
  Buffer.from(
    `version: ${version}\nfiles:\n  - url: ${file}\n    sha512: ${installerSha512}\n    size: ${installer.length}\npath: ${file}\nsha512: ${installerSha512}\nreleaseDate: '2026-12-11T00:00:00.000Z'\n${extra}`,
  );
const signatureFor = (
  raw: Buffer,
  edition: "cloud" | "onprem" = "cloud",
  file = "latest-mac.yml",
) =>
  Buffer.from(
    `v1 ${kid} ${NodeCrypto.sign(null, buildManifestSignaturePayload(edition, file, raw), privateKey).toString("base64")}\n`,
  );

interface Recorded {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

const startServer = (routes: Record<string, (response: NodeHttp.ServerResponse) => void>) => {
  const requests: Recorded[] = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push({ path: request.url ?? "", headers: request.headers });
    const route = routes[(request.url ?? "").split("?")[0] ?? ""];
    if (route) route(response);
    else response.writeHead(404).end();
  });
  return new Promise<{ origin: string; requests: Recorded[]; close: () => Promise<void> }>(
    (resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        resolve({
          origin: `http://127.0.0.1:${port}`,
          requests,
          close: () => new Promise((done) => server.close(() => done())),
        });
      });
    },
  );
};

const send =
  (body: Buffer | string, status = 200, headers: Record<string, string> = {}) =>
  (response: NodeHttp.ServerResponse) => {
    response.writeHead(status, headers).end(body);
  };

/** RA Code's patched ElectronHttpExecutor, with Electron's net request swapped for Node's. */
class NodeHttpExecutor extends ElectronHttpExecutor {
  override createRequest(
    options: NodeHttp.RequestOptions,
    callback: (response: NodeHttp.IncomingMessage) => void,
  ) {
    return NodeHttp.request(
      { ...options, agent: false },
      callback,
    ) as unknown as Electron.ClientRequest;
  }
}

const makeProvider = (
  feedUrl: string,
  overrides: Partial<SignedUpdateProviderOptions> = {},
  updatePublicKeys: ReadonlyArray<UpdatePublicKey> = keys,
) => {
  const executor = new NodeHttpExecutor();
  const provider = new SignedGenericProvider(
    {
      provider: "custom",
      url: feedUrl,
      updateProvider: SignedGenericProvider,
      edition: "cloud",
      expectedChannel: "latest",
      updatePublicKeys,
      ...overrides,
    },
    { channel: "latest", isAddNoCacheQuery: false } as never,
    { executor, isUseMultipleRangeRequest: false, platform: "darwin" } as never,
  );
  return { provider, executor };
};

const errorCode = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return "resolved";
};

describe("SignedGenericProvider over a real HTTP feed", () => {
  const valid = manifest("1.2.4", "RA-Code-1.2.4-arm64.zip", "databaseMigration: 42\n");
  let feed: Awaited<ReturnType<typeof startServer>>;
  let elsewhere: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    elsewhere = await startServer({
      "/releases/t3code/stable/latest-mac.yml": send(valid),
      "/releases/t3code/stable/latest-mac.yml.sig": send(signatureFor(valid)),
    });
    feed = await startServer({
      "/releases/t3code/stable/latest-mac.yml": send(valid),
      "/releases/t3code/stable/latest-mac.yml.sig": send(signatureFor(valid)),
      "/releases/t3code/stable/RA-Code-1.2.4-arm64.zip": send(installer),
      "/releases/t3code/tampered/latest-mac.yml": send(manifest("9.9.9")),
      "/releases/t3code/tampered/latest-mac.yml.sig": send(signatureFor(valid)),
      "/releases/t3code/unsigned/latest-mac.yml": send(valid),
      "/releases/t3code/onprem/latest-mac.yml": send(valid),
      "/releases/t3code/onprem/latest-mac.yml.sig": send(signatureFor(valid, "onprem")),
      "/releases/t3code/huge/latest-mac.yml": send(Buffer.alloc(1024 * 1024 + 1, 0x61)),
      "/releases/t3code/inside/latest-mac.yml": send("", 302, {
        location: "/releases/t3code/inside/moved/latest-mac.yml",
      }),
      "/releases/t3code/inside/moved/latest-mac.yml": send(valid),
      "/releases/t3code/inside/latest-mac.yml.sig": send(signatureFor(valid)),
      "/releases/t3code/sibling/latest-mac.yml": send("", 302, {
        location: "/releases/t3code-evil/latest-mac.yml",
      }),
    });
  });

  afterAll(async () => {
    await feed.close();
    await elsewhere.close();
  });

  it("verifies the raw manifest before parsing and keeps its migration head", async () => {
    const before = feed.requests.length;
    const { provider } = makeProvider(`${feed.origin}/releases/t3code/stable`);
    const info = await provider.getLatestVersion();
    expect(info.version).toBe("1.2.4");
    expect(info.databaseMigration).toBe(42);
    const made = feed.requests.slice(before);
    expect(made.map((request) => request.path)).toEqual([
      "/releases/t3code/stable/latest-mac.yml",
      "/releases/t3code/stable/latest-mac.yml.sig",
    ]);
    // Only the executor's standard headers leave the app: no identifier, token or telemetry.
    for (const request of made) {
      expect(Object.keys(request.headers).sort()).toEqual(
        ["cache-control", "connection", "host", "user-agent"].sort(),
      );
      expect(request.headers["user-agent"]).toBe("electron-builder");
    }
  });

  it("downloads the installer through the patched executor with its sha512 checked", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "racode-signed-download-"));
    const destination = NodePath.join(dir, "RA-Code-1.2.4-arm64.zip");
    const { executor } = makeProvider(`${feed.origin}/releases/t3code/stable`);
    await executor.download(
      new URL(`${feed.origin}/releases/t3code/stable/RA-Code-1.2.4-arm64.zip`),
      destination,
      { cancellationToken: new CancellationToken(), sha512: installerSha512 },
    );
    expect(NodeFS.readFileSync(destination)).toEqual(installer);
    const wrong = NodePath.join(dir, "wrong.zip");
    await expect(
      executor.download(
        new URL(`${feed.origin}/releases/t3code/stable/RA-Code-1.2.4-arm64.zip`),
        wrong,
        {
          cancellationToken: new CancellationToken(),
          sha512: NodeCrypto.createHash("sha512").update("other").digest("base64"),
        },
      ),
    ).rejects.toThrow(/sha512 checksum mismatch/);
  });

  it("refuses tampered, unsigned, other-edition and oversized manifests", async () => {
    const code = (folder: string) =>
      errorCode(
        makeProvider(`${feed.origin}/releases/t3code/${folder}`).provider.getLatestVersion(),
      );
    expect(await code("tampered")).toBe("ERR_UPDATER_INVALID_SIGNATURE");
    expect(await code("unsigned")).toBe("ERR_UPDATER_SIGNATURE_MISSING");
    expect(await code("onprem")).toBe("ERR_UPDATER_INVALID_SIGNATURE");
    expect(await code("huge")).toBe("ERR_UPDATER_RESPONSE_TOO_LARGE");
  });

  it("follows a redirect only inside the feed folder", async () => {
    const inside = await makeProvider(
      `${feed.origin}/releases/t3code/inside`,
    ).provider.getLatestVersion();
    expect(inside.version).toBe("1.2.4");

    const sibling = makeProvider(`${feed.origin}/releases/t3code/sibling`).provider;
    expect(await errorCode(sibling.getLatestVersion())).toBe("ERR_UPDATER_OFF_FEED");
    expect(feed.requests.some((request) => request.path.startsWith("/releases/t3code-evil"))).toBe(
      false,
    );
  });

  it("never sends a request to a redirect target on another origin", async () => {
    const before = elsewhere.requests.length;
    const away = await startServer({
      "/releases/t3code/stable/latest-mac.yml": send("", 302, {
        location: `${elsewhere.origin}/releases/t3code/stable/latest-mac.yml`,
      }),
    });
    try {
      const { provider } = makeProvider(`${away.origin}/releases/t3code/stable`);
      expect(await errorCode(provider.getLatestVersion())).toBe("ERR_UPDATER_OFF_FEED");
      expect(elsewhere.requests.length).toBe(before);
    } finally {
      await away.close();
    }
  });

  it("fails closed with no keys, a superseded feed, or a cancelled check, before any request", async () => {
    const before = feed.requests.length;
    const stable = `${feed.origin}/releases/t3code/stable`;
    expect(await errorCode(makeProvider(stable, {}, []).provider.getLatestVersion())).toBe(
      "ERR_UPDATER_NO_SIGNING_KEYS",
    );
    expect(
      await errorCode(
        makeProvider(stable, { isFeedCurrent: () => false }).provider.getLatestVersion(),
      ),
    ).toBe("ERR_UPDATER_FEED_CHANGED");
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await errorCode(
        makeProvider(stable, { getAbortSignal: () => aborted.signal }).provider.getLatestVersion(),
      ),
    ).toBe("ERR_UPDATER_CANCELLED");
    expect(feed.requests.length).toBe(before);
  });

  it("drops a check whose feed changes between the manifest and its signature", async () => {
    let current = true;
    const changing = await startServer({
      "/releases/t3code/stable/latest-mac.yml": (response) => {
        current = false;
        send(valid)(response);
      },
      "/releases/t3code/stable/latest-mac.yml.sig": send(signatureFor(valid)),
    });
    try {
      const { provider } = makeProvider(`${changing.origin}/releases/t3code/stable`, {
        isFeedCurrent: () => current,
      });
      expect(await errorCode(provider.getLatestVersion())).toBe("ERR_UPDATER_FEED_CHANGED");
      expect(changing.requests.map((request) => request.path)).toEqual([
        "/releases/t3code/stable/latest-mac.yml",
      ]);
    } finally {
      await changing.close();
    }
  });
});
