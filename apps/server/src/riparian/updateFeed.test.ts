// oxlint-disable effecttsgo/node-builtin-import -- tests sign throwaway checksums.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { parseReleasePublicKeyList } from "@t3tools/shared/riparianUpdateSignature";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  fetchFeedFile,
  fetchVerifiedRiparianChecksums,
  resolveServerRiparianUpdateFeed,
  riparianInstallScriptUrl,
  type RiparianServerUpdateBuild,
  verifyRiparianRuntimeEdition,
} from "./updateFeed.ts";

const key = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const cloud: RiparianServerUpdateBuild = {
  edition: "cloud",
  feedUrl: "https://app.riparianai.dev/releases/t3code",
  releasePublicKeys: parseReleasePublicKeyList([
    key.publicKey.export({ format: "pem", type: "spki" }).toString(),
  ]),
};
const onprem: RiparianServerUpdateBuild = {
  ...cloud,
  edition: "onprem",
  feedUrl: "",
};
const resolve = (input: Partial<Parameters<typeof resolveServerRiparianUpdateFeed>[0]>) =>
  resolveServerRiparianUpdateFeed({ env: {}, channel: "stable", build: cloud, ...input }).pipe(
    Effect.catch((error) => Effect.succeed(`error: ${error.reason}`)),
  );

it.effect("resolves the shell's On-Prem server over service.env, and nothing without one", () =>
  Effect.gen(function* () {
    assert.equal(
      yield* resolve({
        build: onprem,
        env: { RIPARIAN_SERVER_URL: "https://shell.example.com" },
        serviceEnv: { RIPARIAN_AUTH_BASE_URL: "https://service.example.com" },
      }),
      "https://shell.example.com/releases/t3code",
    );
    assert.equal(
      yield* resolve({
        build: onprem,
        serviceEnv: { RIPARIAN_AUTH_BASE_URL: "https://service.example.com" },
      }),
      "https://service.example.com/releases/t3code",
    );
    assert.match(
      yield* resolve({
        build: onprem,
        env: { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/releases/t3code" },
      }),
      /none is configured/,
    );
    // A Cloud build with an On-Prem environment is On-Prem too.
    assert.match(yield* resolve({ env: { RIPARIAN_AUTH_MODE: "riparian" } }), /none is configured/);
    assert.equal(yield* resolve({}), "https://app.riparianai.dev/releases/t3code/stable");
    assert.match(yield* resolve({ channel: "preview" }), /no preview update channel/);
  }),
);

it("names the install script a host reinstalls from", () => {
  assert.equal(
    riparianInstallScriptUrl({ env: {}, build: cloud }),
    "https://app.riparianai.dev/releases/t3code/install.sh",
  );
  assert.equal(
    riparianInstallScriptUrl({
      env: { RIPARIAN_SERVER_URL: "http://10.0.0.5:8090" },
      build: onprem,
    }),
    "http://10.0.0.5:8090/releases/t3code/install.sh",
  );
  assert.isNull(riparianInstallScriptUrl({ env: {}, build: onprem }));
});

const respond = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status, headers }))),
  );

it.effect("never follows a feed redirect and caps what it reads", () =>
  Effect.gen(function* () {
    const fetch = (httpClient: HttpClient.HttpClient, maxBytes = 1024) =>
      fetchFeedFile({
        httpClient,
        feedUrl: "https://app.riparianai.dev/releases/t3code/stable",
        fileName: "SHA256SUMS",
        maxBytes,
      }).pipe(Effect.flip);
    const redirected = yield* fetch(
      respond(302, "", { location: "https://elsewhere.example.com/SHA256SUMS" }),
    );
    assert.include(redirected.reason, "never follows");
    const large = yield* fetch(respond(200, "x".repeat(2048)));
    assert.include(large.reason, "exceeds 1024 bytes");
  }),
);

it.live("refuses a real feed redirect once, without retrying it", () =>
  Effect.gen(function* () {
    let hits = 0;
    const server = NodeHttp.createServer((_request, response) => {
      hits += 1;
      response.writeHead(302, { location: "http://127.0.0.1:1/SHA256SUMS" }).end();
    });
    yield* Effect.acquireRelease(
      Effect.promise(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done))),
      () =>
        Effect.promise(
          () =>
            new Promise<void>((done) => {
              server.close(() => done());
              server.closeAllConnections();
            }),
        ),
    );
    const port = (server.address() as NodeNet.AddressInfo).port;
    const httpClient = yield* HttpClient.HttpClient;
    const error = yield* fetchFeedFile({
      httpClient,
      feedUrl: `http://127.0.0.1:${port}/releases/t3code/stable`,
      fileName: "SHA256SUMS",
      maxBytes: 1024,
    }).pipe(Effect.flip);
    assert.include(error.reason, "never follows");
    assert.equal(hits, 1);
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it.effect("trusts checksums only with a valid signature from a baked key", () =>
  Effect.gen(function* () {
    const checksums = `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz\n`;
    const signature = NodeCrypto.sign("sha256", Buffer.from(checksums), key.privateKey).toString(
      "base64",
    );
    const requested: string[] = [];
    const feed = (sig: string) =>
      HttpClient.make((request) => {
        requested.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(request.url.endsWith(".sig") ? sig : checksums),
          ),
        );
      });
    const verified = yield* fetchVerifiedRiparianChecksums({
      httpClient: feed(signature),
      feedUrl: "https://app.riparianai.dev/releases/t3code/stable",
      publicKeys: cloud.releasePublicKeys,
    });
    assert.equal(verified.get("t3-1.2.3-linux-x64.tar.gz"), "a".repeat(64));
    const forged = yield* fetchVerifiedRiparianChecksums({
      httpClient: feed(Buffer.from("forged").toString("base64")),
      feedUrl: "https://app.riparianai.dev/releases/t3code/stable",
      publicKeys: cloud.releasePublicKeys,
    }).pipe(Effect.flip);
    assert.equal(forged.stage, "verify");
    requested.length = 0;
    const keyless = yield* fetchVerifiedRiparianChecksums({
      httpClient: feed(signature),
      feedUrl: "https://app.riparianai.dev/releases/t3code/stable",
      publicKeys: [],
    }).pipe(Effect.flip);
    assert.include(keyless.reason, "no release signing key");
    assert.deepEqual(requested, []);
  }),
);

it.layer(NodeServices.layer)("verifyRiparianRuntimeEdition", (it) => {
  it.effect("needs both the executable's and the web client's stamp to name the edition", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-edition-" });
      yield* fs.makeDirectory(path.join(dir, "client"));
      const verify = (expectedEdition: "cloud" | "onprem") =>
        verifyRiparianRuntimeEdition({ fs, path, runtimeDir: dir, expectedEdition }).pipe(
          Effect.as("ok"),
          Effect.catch((error) => Effect.succeed(error.reason)),
        );
      assert.match(yield* verify("onprem"), /has no riparian-edition.json/);
      yield* fs.writeFileString(path.join(dir, "riparian-edition.json"), '{"edition":"onprem"}\n');
      assert.match(yield* verify("onprem"), /has no client\/riparian-edition.json/);
      yield* fs.writeFileString(
        path.join(dir, "client", "riparian-edition.json"),
        '{"edition":"cloud"}\n',
      );
      assert.match(yield* verify("onprem"), /client\/riparian-edition.json does not name/);
      yield* fs.writeFileString(
        path.join(dir, "client", "riparian-edition.json"),
        '{"edition":"onprem"}\n',
      );
      assert.equal(yield* verify("onprem"), "ok");
      assert.match(yield* verify("cloud"), /does not name the RA Code cloud edition/);
    }),
  );
});
