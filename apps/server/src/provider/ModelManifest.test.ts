// oxlint-disable effecttsgo/node-builtin-import -- Tests serve requests from a real local HTTP listener.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_CLOUD_MODEL_MANIFEST_URL } from "../riparian/endpoints.ts";
import * as ModelManifest from "./ModelManifest.ts";

const REMOTE_UPDATED_AT = "2099-01-01T00:00:00Z";

const REMOTE_MANIFEST: ModelManifest.ModelManifestData = {
  version: 1,
  updatedAt: REMOTE_UPDATED_AT,
  currentModels: {
    codex: ["remote-model"],
    claudeAgent: ["remote-agent-model"],
  },
};

const REMOTE_CLAUDE_MANIFEST: ModelManifest.ModelManifestData = {
  version: 1,
  updatedAt: REMOTE_UPDATED_AT,
  currentModels: {},
  providers: {
    claudeAgent: {
      profiles: {
        synthetic: {
          adapter: { claudeCode: { effortMap: { extreme: "high" } } },
        },
      },
      models: [
        {
          slug: "remote-only-model",
          name: "Remote Only Model",
          status: "current",
          profile: "synthetic",
        },
      ],
    },
  },
};

const remoteClaudeManifestWithCompatibility = (
  compatibility: unknown,
): ModelManifest.ModelManifestData => ({
  ...REMOTE_CLAUDE_MANIFEST,
  providers: {
    claudeAgent: {
      profiles: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.profiles,
      models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models.map((model) => ({
        ...model,
        adapter: { claudeCode: compatibility },
      })),
    },
  },
});

const INVALID_REMOTE_MANIFESTS: ReadonlyArray<ModelManifest.ModelManifestData> = [
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        profiles: {
          synthetic: {
            adapter: { claudeCode: { effortMap: { extreme: 123 } } },
          },
        },
        models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
      },
    },
  },
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        profiles: {},
        models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
      },
    },
  },
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        profiles: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.profiles,
        models: [
          ...REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
          {
            slug: "remote-only-model",
            name: "Duplicate Remote Model",
            status: "current",
            profile: "synthetic",
          },
        ],
      },
    },
  },
  {
    ...REMOTE_CLAUDE_MANIFEST,
    providers: {
      claudeAgent: {
        defaults: { chat: "absent-model" },
        profiles: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.profiles,
        models: REMOTE_CLAUDE_MANIFEST.providers!.claudeAgent!.models,
      },
    },
  },
  remoteClaudeManifestWithCompatibility({ minVersion: "2.x" }),
  remoteClaudeManifestWithCompatibility({ maxVersionExclusive: "2.x" }),
  remoteClaudeManifestWithCompatibility({
    minVersion: "2.2",
    maxVersionExclusive: "2.1",
  }),
];

const layerHttpClient = (handler: () => Response, requested: Array<string> = []) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requested.push(request.url);
      return Effect.succeed(HttpClientResponse.fromWeb(request, handler()));
    }),
  );

const layerService = (input: {
  readonly prefix: string;
  readonly response: () => Response;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly env?: NodeJS.ProcessEnv;
  readonly requested?: Array<string>;
}) =>
  ServerConfig.layerTest(process.cwd(), { prefix: input.prefix }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(ServerSettings.layerTest(input.settings ?? {})),
    Layer.provideMerge(layerHttpClient(input.response, input.requested)),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, input.env ?? {})),
  );

const UPSTREAM_MANIFEST_URL =
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json";

const writeCache = (cache: Parameters<typeof ModelManifest.encodeManifestCache>[0]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.writeFileString(
      path.join(config.stateDir, "model-manifest.json"),
      yield* ModelManifest.encodeManifestCache(cache),
    );
  });

const listen = (handler: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer(handler);
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  ).pipe(
    Effect.map((server) => `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`),
  );

describe("ModelManifest service", () => {
  it.effect("prefers a fetched manifest over the bundle and caches it to disk", () =>
    Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      const refreshed = yield* service.refresh;
      assert.deepStrictEqual(refreshed, REMOTE_MANIFEST);

      const rebooted = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* rebooted.current, REMOTE_MANIFEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-fetch-test",
          response: () => Response.json(REMOTE_MANIFEST),
        }),
      ),
    ),
  );

  it.effect(
    "ignores older remote edits without replacing the current manifest or disk cache",
    () => {
      let remote = { ...REMOTE_MANIFEST, updatedAt: "2000-01-01T00:00:00Z" };
      return Effect.gen(function* () {
        const service = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
        assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);

        remote = { ...REMOTE_MANIFEST, updatedAt: REMOTE_UPDATED_AT };
        assert.deepStrictEqual(yield* service.forceRefresh, REMOTE_MANIFEST);
        remote = { ...REMOTE_MANIFEST, updatedAt: ModelManifest.BUNDLED_MODEL_MANIFEST.updatedAt! };
        assert.deepStrictEqual(yield* service.forceRefresh, REMOTE_MANIFEST);
        const rebooted = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* rebooted.current, REMOTE_MANIFEST);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "model-manifest-stale-fetch-test",
            response: () => Response.json(remote),
          }),
        ),
      );
    },
  );

  it.effect("preserves the last-good remote cache when later payloads are invalid", () => {
    let responseIndex = 0;
    const responses = [REMOTE_CLAUDE_MANIFEST, ...INVALID_REMOTE_MANIFESTS];

    return Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* service.refresh, REMOTE_CLAUDE_MANIFEST);

      for (const _invalid of INVALID_REMOTE_MANIFESTS) {
        yield* TestClock.adjust("1 hour");
        responseIndex += 1;
        assert.deepStrictEqual(yield* service.refresh, REMOTE_CLAUDE_MANIFEST);
      }

      const rebooted = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* rebooted.current, REMOTE_CLAUDE_MANIFEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-last-good-test",
          response: () => Response.json(responses[responseIndex]),
        }),
      ),
    );
  });

  it.effect("drops a disk cache of a manifest older than the bundled one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const cachePath = path.join(config.stateDir, "model-manifest.json");
      const { updatedAt: _undated, ...undatedManifest } = REMOTE_MANIFEST;
      for (const stale of [
        undatedManifest,
        { ...REMOTE_MANIFEST, updatedAt: "2000-01-01T00:00:00Z" },
        // The last bundle before Antigravity below 1.5 became broken.
        { ...REMOTE_MANIFEST, updatedAt: "2026-11-14T15:58:47Z" },
      ]) {
        yield* fs.writeFileString(
          cachePath,
          yield* ModelManifest.encodeManifestCache({
            fetchedAtMs: 0,
            sourceUrl: DEFAULT_CLOUD_MODEL_MANIFEST_URL,
            manifest: stale,
          }),
        );
        const service = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
      }

      yield* fs.writeFileString(
        cachePath,
        yield* ModelManifest.encodeManifestCache({
          fetchedAtMs: 0,
          sourceUrl: DEFAULT_CLOUD_MODEL_MANIFEST_URL,
          manifest: REMOTE_MANIFEST,
        }),
      );
      const later = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* later.current, REMOTE_MANIFEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-newer-bundle-test",
          response: () => Response.json(REMOTE_MANIFEST),
        }),
      ),
    ),
  );

  it.effect("does not fetch when provider update checks are disabled", () =>
    Effect.gen(function* () {
      let fetchCount = 0;
      const service = yield* ModelManifest.make.pipe(
        Effect.provide(
          layerHttpClient(() => {
            fetchCount += 1;
            return Response.json(REMOTE_MANIFEST);
          }),
        ),
      );
      assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.forceRefresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.strictEqual(fetchCount, 0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-optout-test",
          response: () => Response.json(REMOTE_MANIFEST),
          settings: { enableProviderUpdateChecks: false },
        }),
      ),
    ),
  );
});

describe("ModelManifest Riparian endpoints", () => {
  const remoteResponse = () => Response.json(REMOTE_MANIFEST);

  it.effect("defaults to the Riparian Stage model list, never upstream's", () => {
    const requested: Array<string> = [];
    return Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* service.refresh, REMOTE_MANIFEST);
      assert.deepStrictEqual(requested, ["https://app.riparianai.dev/releases/t3code/models.json"]);
      assert.isFalse(requested.some((url) => url.includes("raw.githubusercontent.com")));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-cloud-url-test",
          response: remoteResponse,
          requested,
        }),
      ),
    );
  });

  it.effect.each<{ readonly env: NodeJS.ProcessEnv; readonly origin: string }>([
    {
      env: { RIPARIAN_KEY_SET: "prod" },
      origin: "https://app.riparian.ai",
    },
    {
      env: { RIPARIAN_SERVER_URL: "https://riparian.example.com/" },
      origin: "https://riparian.example.com",
    },
    {
      env: { RIPARIAN_AUTH_BASE_URL: "https://auth.example.com" },
      origin: "https://auth.example.com",
    },
    {
      env: { RIPARIAN_EDITION: "onprem", RIPARIAN_SERVER_URL: "https://riparian.corp.internal" },
      origin: "https://riparian.corp.internal",
    },
  ])("fetches from the configured Riparian server %#", ({ env, origin }) => {
    const requested: Array<string> = [];
    return Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* service.refresh, REMOTE_MANIFEST);
      assert.deepStrictEqual(requested, [`${origin}/releases/t3code/models.json`]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-server-url-test",
          response: remoteResponse,
          env,
          requested,
        }),
      ),
    );
  });

  it.effect.each([
    { T3CODE_MODEL_MANIFEST_URL: UPSTREAM_MANIFEST_URL },
    { T3CODE_MODEL_MANIFEST_URL: "off" },
    { RIPARIAN_EDITION: "onprem" },
    { RIPARIAN_AUTH_MODE: "riparian", RIPARIAN_SERVER_URL: "not a url" },
    { T3CODE_SELF_HOSTED_RELAY: "1", RIPARIAN_SERVER_URL: "https://t3.codes" },
    {
      RIPARIAN_EDITION: "onprem",
      RIPARIAN_SERVER_URL: "https://riparian.corp.internal",
      T3CODE_MODEL_MANIFEST_URL: "https://app.riparian.ai/releases/t3code/models.json",
    },
  ])("uses only the bundled model list without a request %#", (env) => {
    const requested: Array<string> = [];
    return Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.forceRefresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.refreshOnDemand, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(requested, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-bundled-only-test",
          response: remoteResponse,
          env,
          requested,
        }),
      ),
    );
  });

  it.effect.each([
    () => new Response("not found", { status: 404 }),
    () => new Response("unavailable", { status: 503 }),
    () => {
      throw new TypeError("fetch failed");
    },
  ])("falls back to the bundled model list when the server cannot serve it %#", (response) =>
    Effect.gen(function* () {
      const service = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerService({ prefix: "model-manifest-offline-test", response })),
    ),
  );

  it.effect("ignores a cached model list from upstream or another server", () =>
    Effect.gen(function* () {
      for (const sourceUrl of [
        undefined,
        UPSTREAM_MANIFEST_URL,
        "https://other.example.com/releases/t3code/models.json",
      ]) {
        yield* writeCache({
          fetchedAtMs: 0,
          ...(sourceUrl === undefined ? {} : { sourceUrl }),
          manifest: REMOTE_MANIFEST,
        });
        const service = yield* ModelManifest.make;
        assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({ prefix: "model-manifest-legacy-cache-test", response: remoteResponse }),
      ),
    ),
  );

  it.effect("ignores a cached Cloud model list in unconfigured On-Prem", () => {
    const requested: Array<string> = [];
    return Effect.gen(function* () {
      yield* writeCache({
        fetchedAtMs: 0,
        sourceUrl: DEFAULT_CLOUD_MODEL_MANIFEST_URL,
        manifest: REMOTE_MANIFEST,
      });
      const service = yield* ModelManifest.make;
      assert.deepStrictEqual(yield* service.current, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(yield* service.refresh, ModelManifest.BUNDLED_MODEL_MANIFEST);
      assert.deepStrictEqual(requested, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-onprem-cache-test",
          response: remoteResponse,
          env: { RIPARIAN_EDITION: "onprem" },
          requested,
        }),
      ),
    );
  });

  it.effect("never follows a redirect to another host", () =>
    Effect.gen(function* () {
      for (const status of [302, 307, 308]) {
        const redirectHits: Array<string> = [];
        const target = yield* listen((request, response) => {
          redirectHits.push(request.url ?? "");
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(REMOTE_MANIFEST));
        });
        const server = yield* listen((_request, response) => {
          response.writeHead(status, { location: `${target}/models.json` }).end();
        });

        const refreshed = yield* Effect.gen(function* () {
          const service = yield* ModelManifest.make;
          return yield* service.refresh;
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "model-manifest-redirect-test" }).pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(ServerSettings.layerTest({})),
              Layer.provideMerge(FetchHttpClient.layer),
              Layer.provideMerge(
                Layer.succeed(HostProcess.Environment, { RIPARIAN_SERVER_URL: server }),
              ),
            ),
          ),
        );

        assert.deepStrictEqual(refreshed, ModelManifest.BUNDLED_MODEL_MANIFEST, `status ${status}`);
        assert.deepStrictEqual(redirectHits, [], `status ${status}`);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("never lets a baked Cloud URL win in an On-Prem build", () => {
    const requested: Array<string> = [];
    return Effect.gen(function* () {
      vi.stubGlobal("__T3CODE_BUILD_RIPARIAN_EDITION__", "onprem");
      vi.stubGlobal("__T3CODE_BUILD_MODEL_MANIFEST_URL__", DEFAULT_CLOUD_MODEL_MANIFEST_URL);
      vi.resetModules();
      const OnPremModelManifest = yield* Effect.promise(() => import("./ModelManifest.ts"));
      vi.unstubAllGlobals();
      const service = yield* OnPremModelManifest.make;
      assert.deepStrictEqual(
        yield* service.forceRefresh,
        OnPremModelManifest.BUNDLED_MODEL_MANIFEST,
      );
      assert.deepStrictEqual(requested, []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerService({
          prefix: "model-manifest-onprem-build-test",
          response: remoteResponse,
          requested,
        }),
      ),
    );
  });
});
