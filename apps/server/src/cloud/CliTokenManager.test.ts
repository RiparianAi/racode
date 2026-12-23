// oxlint-disable t3code/no-mock-soup-in-tests -- pre-existing Riparian fork On-Prem CLI auth tests using Layer.mock
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";

const TEST_ENV = {
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
  T3CODE_HOSTED_APP_URL: "https://hosted.example.test",
};

interface RecordedTokenRequest {
  readonly url: string;
  readonly params: URLSearchParams;
}

const TestIdTokenHeaderJson = Schema.fromJsonString(Schema.Struct({ alg: Schema.Literal("none") }));
const TestIdTokenPayloadJson = Schema.fromJsonString(Schema.Struct({ email: Schema.String }));
const encodeTestIdTokenHeader = Schema.encodeSync(TestIdTokenHeaderJson);
const encodeTestIdTokenPayload = Schema.encodeSync(TestIdTokenPayloadJson);
const idTokenWithEmail = (() => {
  const header = Base64Url.encode(encodeTestIdTokenHeader({ alg: "none" }));
  const payload = Base64Url.encode(encodeTestIdTokenPayload({ email: "theo@example.test" }));
  return `${header}.${payload}.`;
})();

const TestTokenResponseJson = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.String,
    id_token: Schema.String,
    expires_in: Schema.Number,
    token_type: Schema.String,
  }),
);
const encodeTestTokenResponse = Schema.encodeSync(TestTokenResponseJson);

const provideTestEnv = Effect.provide(
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: TEST_ENV })),
);

interface DeviceFlowServer {
  readonly requests: Array<RecordedTokenRequest>;
  readonly tokenReplies: Array<{ readonly status: number; readonly body: string }>;
}

const DEVICE_AUTHORIZATION_BODY = JSON.stringify({
  device_code: "device-code-1",
  user_code: "BCDF-GHJK",
  verification_uri: "https://accounts.example.test/device",
  verification_uri_complete: "https://accounts.example.test/device?user_code=BCDF-GHJK",
  expires_in: 600,
  interval: 5,
});

const oauthError = (error: string) => ({ status: 400, body: JSON.stringify({ error }) });
const tokenGranted = {
  status: 200,
  body: encodeTestTokenResponse({
    access_token: "access-token-1",
    refresh_token: "refresh-token-1",
    id_token: idTokenWithEmail,
    expires_in: 3600,
    token_type: "bearer",
  }),
};

const layerDeviceFlow = (server: DeviceFlowServer) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        server.requests.push({ url: request.url, params: new URLSearchParams(body) });
        const reply = request.url.endsWith("/oauth/device_authorization")
          ? { status: 200, body: DEVICE_AUTHORIZATION_BODY }
          : ((server.tokenReplies.length > 1
              ? server.tokenReplies.shift()
              : server.tokenReplies[0]) ?? oauthError("invalid_grant"));
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(reply.body, {
              status: reply.status,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      }),
    ),
  );

const tokenRequests = (requests: ReadonlyArray<RecordedTokenRequest>) =>
  requests.filter((request) => request.url.endsWith("/oauth/token"));

const expiredStoredToken = new TextEncoder().encode(
  JSON.stringify({ accessToken: "expired", refreshToken: "refresh-token-1", expiresAtEpochMs: 0 }),
);

const layerSeededSecretStore = ServerSecretStore.layer.pipe(
  Layer.tap((context) =>
    Context.get(context, ServerSecretStore.ServerSecretStore).set(
      "cloud-cli-oauth-token",
      expiredStoredToken,
    ),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-cli-token-manager-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.orDie,
);

const provideRefreshManager = (
  httpClient: HttpClient.HttpClient,
  secrets: Layer.Layer<ServerSecretStore.ServerSecretStore> = layerSeededSecretStore,
) =>
  Effect.provide(
    CliTokenManager.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, httpClient),
          secrets,
          ExternalLauncher.layer.pipe(Layer.provide(NodeServices.layer)),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env: TEST_ENV }))),
    ),
  );

it.effect(
  "persists rotated credentials under the lock despite shutdown, while queued callers can cancel",
  () =>
    Effect.gen(function* () {
      const requestStarted = yield* Deferred.make<void>();
      const releaseRequest = yield* Deferred.make<void>();
      const persistStarted = yield* Deferred.make<void>();
      const releasePersist = yield* Deferred.make<void>();
      let reads = 0;
      let tokenExchangeRequests = 0;
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/oauth/token")) {
            tokenExchangeRequests++;
            if (tokenExchangeRequests > 1) {
              return yield* Effect.die("unexpected second /oauth/token request");
            }
          }
          yield* Deferred.succeed(requestStarted, undefined);
          yield* Deferred.await(releaseRequest);
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              access_token: "rotated-access",
              refresh_token: "rotated-refresh",
              expires_in: 3600,
              token_type: "bearer",
            }),
          );
        }),
      );
      const secrets = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const real = yield* ServerSecretStore.ServerSecretStore;
          return ServerSecretStore.ServerSecretStore.of({
            ...real,
            get: (name) =>
              Effect.sync(() => {
                reads++;
              }).pipe(Effect.andThen(real.get(name))),
            set: (name, value) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(persistStarted, undefined);
                yield* Deferred.await(releasePersist);
                yield* real.set(name, value);
              }),
          });
        }),
      ).pipe(Layer.provide(layerSeededSecretStore));

      yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        const refresh = yield* manager.getExisting.pipe(Effect.forkChild);
        assert.isTrue(
          yield* Effect.raceFirst(
            Deferred.await(requestStarted).pipe(Effect.as(true)),
            Fiber.await(refresh).pipe(Effect.as(false)),
          ),
          "refresh failed before reaching the endpoint",
        );
        const waiter = yield* manager.getExisting.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Fiber.interrupt(waiter);
        assert.equal(reads, 1, "queued caller must not read credentials during refresh");
        const interruption = yield* Fiber.interrupt(refresh).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseRequest, undefined);
        const reachedPersist = yield* Effect.raceFirst(
          Deferred.await(persistStarted).pipe(Effect.as(true)),
          Fiber.await(refresh).pipe(Effect.as(false)),
        );
        assert.isTrue(reachedPersist, "shutdown discarded the rotated credential");
        const reader = yield* manager.getExisting.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        assert.equal(reads, 1, "credential lock must cover persistence");
        yield* Deferred.succeed(releasePersist, undefined);
        yield* Fiber.join(interruption);
        const token = Option.getOrThrow(yield* Fiber.join(reader));
        assert.equal(token.refreshToken, "rotated-refresh");
        assert.equal(token.accessToken, "rotated-access");
        assert.equal(tokenExchangeRequests, 1);
        assert.equal(reads, 2);
      }).pipe(
        Effect.ensuring(Deferred.succeed(releaseRequest, undefined)),
        Effect.ensuring(Deferred.succeed(releasePersist, undefined)),
        provideRefreshManager(httpClient, secrets),
      );
    }),
);

it.effect.each([
  { status: 400, code: "invalid_grant", requiresLogin: true, diagnostic: true },
  { status: 403, code: "private-provider-secret", requiresLogin: true, diagnostic: false },
  { status: 429, code: "invalid_grant", requiresLogin: false, diagnostic: false },
])(
  "refresh HTTP $status exposes only a safe login diagnostic",
  ({ status, code, requiresLogin, diagnostic }) =>
    Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      const error = yield* manager.getExisting.pipe(Effect.flip);
      assert.instanceOf(error, CliTokenManager.CloudCliCredentialRefreshError);
      assert.equal(error.requiresLogin, requiresLogin);
      assert.equal(error.message.includes("t3 connect login"), requiresLogin);
      assert.equal(error.message.includes("OAuth error: invalid_grant"), diagnostic);
      assert.notInclude(error.message, "private");
      assert.equal(error.message.includes("OAuth error:"), diagnostic);
      assert.isTrue(yield* manager.hasCredential);
    }).pipe(
      provideRefreshManager(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                {
                  error: code,
                  error_description: "private-description",
                  refresh_token: "private-refresh-token",
                },
                { status },
              ),
            ),
          ),
        ),
      ),
    ),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "CliTokenManager.deviceAuthorizationLogin",
  (it) => {
    it.effect("requests a device code, shows it, and polls until Clerk grants the token", () =>
      Effect.gen(function* () {
        const server: DeviceFlowServer = {
          requests: [],
          tokenReplies: [oauthError("authorization_pending"), tokenGranted],
        };
        const prompts: Array<CliTokenManager.DeviceAuthorizationPrompt> = [];

        const fiber = yield* CliTokenManager.deviceAuthorizationLogin((prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
          }),
        ).pipe(Effect.provide(layerDeviceFlow(server)), provideTestEnv, Effect.forkChild);

        yield* TestClock.adjust(Duration.seconds(10));
        const { token, identity } = yield* Fiber.join(fiber);

        assert.deepEqual(prompts, [
          {
            verificationUri: "https://accounts.example.test/device",
            verificationUriComplete: "https://accounts.example.test/device?user_code=BCDF-GHJK",
            userCode: "BCDF-GHJK",
            expiresIn: Duration.seconds(600),
          },
        ]);
        assert.equal(token.accessToken, "access-token-1");
        assert.equal(token.refreshToken, "refresh-token-1");
        assert.equal(token.identity, "theo@example.test");
        assert.equal(identity, "theo@example.test");

        const authorization = server.requests[0]!;
        assert.equal(authorization.url, "https://clerk.example.test/oauth/device_authorization");
        assert.equal(authorization.params.get("client_id"), "oauth_client_test");
        assert.equal(authorization.params.get("scope"), "openid profile email offline_access");

        const polls = tokenRequests(server.requests);
        assert.lengthOf(polls, 2);
        for (const poll of polls) {
          assert.equal(poll.url, "https://clerk.example.test/oauth/token");
          assert.equal(
            poll.params.get("grant_type"),
            "urn:ietf:params:oauth:grant-type:device_code",
          );
          assert.equal(poll.params.get("device_code"), "device-code-1");
          assert.equal(poll.params.get("client_id"), "oauth_client_test");
        }
      }),
    );
  },
);

const RIPARIAN_A = "https://riparian-a.acme.test";
const RIPARIAN_B = "http://10.0.0.20:8080";
const riparianEnv = (authBaseUrl: string, relayUrl = "http://10.0.0.5:8091") => ({
  RIPARIAN_AUTH_MODE: "riparian",
  RIPARIAN_AUTH_BASE_URL: authBaseUrl,
  T3CODE_RELAY_URL: relayUrl,
  T3CODE_SELF_HOSTED_RELAY: "1",
});

interface RecordedJsonRequest {
  readonly method: string;
  readonly url: string;
  readonly json: Record<string, unknown> | null;
  readonly authorization: string | undefined;
}

type Reply = { readonly status: number; readonly body: unknown };

const problemReply = (status: number, error?: string): Reply => ({
  status,
  body: { type: "about:blank", title: "Bad Request", status, ...(error ? { error } : {}) },
});

const riparianGrant = (n: number, expiresIn = 3600): Reply => ({
  status: 200,
  body: {
    access_token: `relay-jwt-${n}`,
    token_type: "Bearer",
    expires_in: expiresIn,
    expires_at: "2026-12-11T20:00:00Z",
    refresh_token: `rip_drt_${n}`,
    refresh_token_expires_at: "2027-01-10T20:00:00Z",
    user: { id: "usr_1", email: "owner@acme.local" },
  },
});

const riparianServer = (
  routes: Record<string, Array<Reply>>,
  requests: Array<RecordedJsonRequest>,
) =>
  HttpClient.make((request) =>
    Effect.suspend(() => {
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push({
        method: request.method,
        url: request.url,
        json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
        authorization: request.headers.authorization,
      });
      const queue = routes[request.url];
      const reply = (queue && queue.length > 1 ? queue.shift() : queue?.[0]) ?? {
        status: 404,
        body: {},
      };
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(reply.status === 204 ? null : JSON.stringify(reply.body), {
            status: reply.status,
            headers: {
              "content-type": reply.status >= 400 ? "application/problem+json" : "application/json",
            },
          }),
        ),
      );
    }),
  );

/** An in-memory secret store, keyed by name, shared by the managers a test builds. */
const memorySecrets = (store: Map<string, Uint8Array>) =>
  Layer.mock(ServerSecretStore.ServerSecretStore)({
    get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
    set: (name, value) => Effect.sync(() => void store.set(name, new Uint8Array(value))),
    remove: (name) => Effect.sync(() => void store.delete(name)),
  });

const provideManager = (
  env: Readonly<Record<string, string>>,
  httpClient: HttpClient.HttpClient,
  store: Map<string, Uint8Array>,
  secrets = memorySecrets(store),
) =>
  Effect.provide(
    CliTokenManager.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, httpClient),
          secrets,
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    ),
  );

const storedTokens = (store: Map<string, Uint8Array>) =>
  [...store.entries()].map(([name, bytes]) => ({
    name,
    token: JSON.parse(new TextDecoder().decode(bytes)) as CliTokenManager.PersistedToken,
  }));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "CliTokenManager in On-Prem (Riparian) mode",
  (it) => {
    it.effect(
      "runs the JSON device flow, backing off on 429 and slow_down, with no Clerk calls",
      () =>
        Effect.gen(function* () {
          const requests: Array<RecordedJsonRequest> = [];
          const http = riparianServer(
            {
              [`${RIPARIAN_A}/api/v1/auth/device/start`]: [
                {
                  status: 200,
                  body: {
                    device_code: "rip_dev_1",
                    user_code: "BCDF-GHJK",
                    verification_uri: `${RIPARIAN_A}/auth/device`,
                    verification_uri_complete: `${RIPARIAN_A}/auth/device?user_code=BCDF-GHJK`,
                    expires_in: 600,
                    interval: 5,
                  },
                },
              ],
              [`${RIPARIAN_A}/api/v1/auth/device/token`]: [
                problemReply(400, "authorization_pending"),
                { status: 429, body: { status: 429 } },
                problemReply(400, "slow_down"),
                riparianGrant(1),
              ],
            },
            requests,
          );
          const prompts: Array<CliTokenManager.DeviceAuthorizationPrompt> = [];
          const fiber = yield* CliTokenManager.deviceAuthorizationLogin((prompt) =>
            Effect.sync(() => void prompts.push(prompt)),
          ).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.provide(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: riparianEnv(RIPARIAN_A) })),
            ),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(60));
          const { token, identity } = yield* Fiber.join(fiber);

          assert.equal(identity, "owner@acme.local");
          assert.equal(token.accessToken, "relay-jwt-1");
          assert.equal(token.refreshToken, "rip_drt_1");
          assert.equal(
            prompts[0]?.verificationUriComplete,
            `${RIPARIAN_A}/auth/device?user_code=BCDF-GHJK`,
          );
          assert.deepEqual(requests[0]?.json, { client_id: "t3-connect" });
          const polls = requests.filter((r) => r.url.endsWith("/device/token"));
          assert.lengthOf(polls, 4);
          for (const poll of polls) {
            assert.deepEqual(poll.json, {
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              device_code: "rip_dev_1",
              client_id: "t3-connect",
            });
          }
          assert.isTrue(requests.every((r) => r.url.startsWith(RIPARIAN_A)));
        }),
    );

    it.effect("refuses an approval link on another origin before showing it", () =>
      Effect.gen(function* () {
        const prompts: Array<CliTokenManager.DeviceAuthorizationPrompt> = [];
        const error = yield* CliTokenManager.deviceAuthorizationLogin((prompt) =>
          Effect.sync(() => void prompts.push(prompt)),
        ).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            riparianServer(
              {
                [`${RIPARIAN_A}/api/v1/auth/device/start`]: [
                  {
                    status: 200,
                    body: {
                      device_code: "rip_dev_1",
                      user_code: "BCDF-GHJK",
                      verification_uri: "https://evil.example/auth/device",
                      expires_in: 600,
                      interval: 5,
                    },
                  },
                ],
              },
              [],
            ),
          ),
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: riparianEnv(RIPARIAN_A) })),
          ),
          Effect.flip,
        );
        assert.instanceOf(error, CliTokenManager.CloudCliAuthorizationError);
        assert.lengthOf(prompts, 0);
      }),
    );
  },
);

it.effect("binds credentials to their server and relay, and never sends one elsewhere", () =>
  Effect.gen(function* () {
    const store = new Map<string, Uint8Array>();
    const requests: Array<RecordedJsonRequest> = [];
    const http = riparianServer(
      {
        [`${RIPARIAN_A}/api/v1/auth/device/token`]: [riparianGrant(2)],
        [`${RIPARIAN_B}/api/v1/auth/device/token`]: [riparianGrant(9)],
      },
      requests,
    );
    const expired = { accessToken: "relay-jwt-0", refreshToken: "rip_drt_0", expiresAtEpochMs: 0 };

    yield* Effect.gen(function* () {
      yield* (yield* CliTokenManager.CloudCliTokenManager).store(expired);
    }).pipe(provideManager(riparianEnv(RIPARIAN_A), http, store));
    const [saved] = storedTokens(store);
    assert.equal(saved?.token.provider, "riparian");
    assert.equal(saved?.token.authOrigin, RIPARIAN_A);
    assert.equal(saved?.token.relayOrigin, "http://10.0.0.5:8091");

    // Another Riparian server, the same server with another relay, and Clerk see nothing.
    for (const env of [
      riparianEnv(RIPARIAN_B),
      riparianEnv(RIPARIAN_A, "http://10.0.0.6:8091"),
      TEST_ENV,
    ]) {
      const seen = yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        return [yield* manager.hasCredential, yield* manager.getExisting] as const;
      }).pipe(provideManager(env, http, store));
      assert.isFalse(seen[0]);
      assert.isTrue(Option.isNone(seen[1]));
    }
    assert.lengthOf(requests, 0);

    // A file for this binding that names another server is refused too.
    const forged = new TextEncoder().encode(
      JSON.stringify({
        ...expired,
        provider: "riparian",
        authOrigin: RIPARIAN_B,
        relayOrigin: "http://10.0.0.5:8091",
      }),
    );
    store.set(saved!.name, forged);
    const forgedSeen = yield* Effect.gen(function* () {
      return yield* (yield* CliTokenManager.CloudCliTokenManager).getExisting;
    }).pipe(provideManager(riparianEnv(RIPARIAN_A), http, store));
    assert.isTrue(Option.isNone(forgedSeen));
    assert.lengthOf(requests, 0);

    // Its own server refreshes it, with JSON, and rotates it.
    store.set(saved!.name, new TextEncoder().encode(JSON.stringify({ ...saved!.token })));
    const refreshed = yield* Effect.gen(function* () {
      return yield* (yield* CliTokenManager.CloudCliTokenManager).getExisting;
    }).pipe(provideManager(riparianEnv(RIPARIAN_A), http, store));
    assert.equal(Option.getOrThrow(refreshed).refreshToken, "rip_drt_2");
    assert.deepEqual(
      requests.map((r) => [r.url, r.json]),
      [
        [
          `${RIPARIAN_A}/api/v1/auth/device/token`,
          { grant_type: "refresh_token", refresh_token: "rip_drt_0", client_id: "t3-connect" },
        ],
      ],
    );
  }),
);

it.effect("recovers when another process already rotated the refresh token", () =>
  Effect.gen(function* () {
    const store = new Map<string, Uint8Array>();
    const requests: Array<RecordedJsonRequest> = [];
    const env = riparianEnv(RIPARIAN_A);
    let secretName = "";
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push({
          method: request.method,
          url: request.url,
          json: null,
          authorization: undefined,
        });
        // A sibling rotated first: the stored token is now fresh, and ours is spent.
        store.set(
          secretName,
          new TextEncoder().encode(
            JSON.stringify({
              accessToken: "relay-jwt-sibling",
              refreshToken: "rip_drt_sibling",
              expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              provider: "riparian",
              authOrigin: RIPARIAN_A,
              relayOrigin: "http://10.0.0.5:8091",
            }),
          ),
        );
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(problemReply(400, "invalid_grant").body), { status: 400 }),
        );
      }),
    );
    yield* Effect.gen(function* () {
      yield* (yield* CliTokenManager.CloudCliTokenManager).store({
        accessToken: "relay-jwt-0",
        refreshToken: "rip_drt_0",
        expiresAtEpochMs: 0,
      });
    }).pipe(provideManager(env, http, store));
    secretName = [...store.keys()][0]!;
    const token = yield* Effect.gen(function* () {
      return yield* (yield* CliTokenManager.CloudCliTokenManager).getExisting;
    }).pipe(provideManager(env, http, store));
    assert.equal(Option.getOrThrow(token).refreshToken, "rip_drt_sibling");
    assert.lengthOf(requests, 1);
  }),
);

it.effect("asks to sign in again when the Riparian refresh token is spent or revoked", () =>
  Effect.gen(function* () {
    const store = new Map<string, Uint8Array>();
    const env = riparianEnv(RIPARIAN_A);
    const http = riparianServer(
      { [`${RIPARIAN_A}/api/v1/auth/device/token`]: [problemReply(400, "invalid_grant")] },
      [],
    );
    const error = yield* Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      yield* manager.store({ accessToken: "a", refreshToken: "rip_drt_0", expiresAtEpochMs: 0 });
      return yield* manager.getExisting.pipe(Effect.flip);
    }).pipe(provideManager(env, http, store));
    assert.instanceOf(error, CliTokenManager.CloudCliCredentialRefreshError);
    assert.isTrue(error.requiresLogin);
    assert.include(error.message, "OAuth error: invalid_grant");

    const limited = yield* Effect.gen(function* () {
      return yield* (yield* CliTokenManager.CloudCliTokenManager).getExisting.pipe(Effect.flip);
    }).pipe(
      provideManager(
        env,
        riparianServer(
          { [`${RIPARIAN_A}/api/v1/auth/device/token`]: [{ status: 429, body: {} }] },
          [],
        ),
        store,
      ),
    );
    assert.instanceOf(limited, CliTokenManager.CloudCliCredentialRefreshError);
    assert.isFalse((limited as CliTokenManager.CloudCliCredentialRefreshError).requiresLogin);
  }),
);

it.effect("revokes the refresh token at its own server on logout, then forgets it", () =>
  Effect.gen(function* () {
    const store = new Map<string, Uint8Array>();
    const requests: Array<RecordedJsonRequest> = [];
    const http = riparianServer(
      { [`${RIPARIAN_A}/api/v1/auth/logout`]: [{ status: 204, body: "" }] },
      requests,
    );
    yield* Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      yield* manager.store({
        accessToken: "relay-jwt-1",
        refreshToken: "rip_drt_1",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
      });
      assert.equal(yield* manager.clear, "cleared");
      assert.isFalse(yield* manager.hasCredential);
    }).pipe(provideManager(riparianEnv(RIPARIAN_A), http, store));
    assert.equal(store.size, 0);
    assert.deepEqual(
      requests.map((r) => [r.method, r.url, r.authorization]),
      [["POST", `${RIPARIAN_A}/api/v1/auth/logout`, "Bearer rip_drt_1"]],
    );
  }),
);

const seedClerkAndRiparianCredentials = Effect.fn("test.seedCredentials")(function* () {
  const store = new Map([["cloud-cli-oauth-token", expiredStoredToken]]);
  yield* Effect.gen(function* () {
    yield* (yield* CliTokenManager.CloudCliTokenManager).store({
      accessToken: "relay-jwt-1",
      refreshToken: "rip_drt_1",
      expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
    });
  }).pipe(provideManager(riparianEnv(RIPARIAN_A), riparianServer({}, []), store));
  assert.equal(store.size, 2);
  return store;
});

const { RIPARIAN_AUTH_BASE_URL: _authUrl, ...withoutAuthUrl } = riparianEnv(RIPARIAN_A);
const { T3CODE_RELAY_URL: _relayUrl, ...withoutRelayUrl } = riparianEnv(RIPARIAN_A);

it.effect.each([withoutAuthUrl, withoutRelayUrl, { RIPARIAN_AUTH_MODE: "riparian" }])(
  "has no credential, but keeps every stored one, without On-Prem sign-in settings: %j",
  (env) =>
    Effect.gen(function* () {
      const store = yield* seedClerkAndRiparianCredentials();
      const requests: Array<RecordedJsonRequest> = [];
      yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        assert.isFalse(yield* manager.hasCredential);
        assert.isTrue(Option.isNone(yield* manager.getExisting));
        assert.equal(yield* manager.clear, "unconfigured");
        assert.equal(store.size, 2);

        const token = { accessToken: "a", refreshToken: "r", expiresAtEpochMs: 0 };
        assert.instanceOf(
          yield* Effect.flip(manager.store(token)),
          CliTokenManager.CloudCliAuthorizationError,
        );
        assert.instanceOf(
          yield* Effect.flip(manager.get),
          CliTokenManager.CloudCliAuthorizationError,
        );
      }).pipe(provideManager(env, riparianServer({}, requests), store));
      assert.equal(store.size, 2);
      assert.lengthOf(requests, 0);
    }),
);

it.effect.each([
  riparianEnv("http://public.example.com"),
  riparianEnv(RIPARIAN_A, "http://public.example.com"),
  // One missing setting must not hide the other's invalid value.
  { ...withoutAuthUrl, T3CODE_RELAY_URL: "http://public.example.com" },
  { ...withoutRelayUrl, RIPARIAN_AUTH_BASE_URL: "http://public.example.com" },
])("fails, and keeps every stored credential, on an invalid On-Prem URL: %j", (env) =>
  Effect.gen(function* () {
    const store = yield* seedClerkAndRiparianCredentials();
    yield* Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      assert.instanceOf(
        yield* Effect.flip(manager.hasCredential),
        CliTokenManager.CloudCliCredentialReadError,
      );
      assert.instanceOf(
        yield* Effect.flip(manager.clear),
        CliTokenManager.CloudCliCredentialRemovalError,
      );
    }).pipe(provideManager(env, riparianServer({}, []), store));
    assert.equal(store.size, 2);
  }),
);

it.effect.each([TEST_ENV, riparianEnv(RIPARIAN_A)])(
  "reports a corrupt credential or a failing secret store, never a missing sign-in: %j",
  (env) =>
    Effect.gen(function* () {
      const store = yield* seedClerkAndRiparianCredentials();
      for (const name of store.keys()) store.set(name, new TextEncoder().encode("{"));
      const readError = Effect.gen(function* () {
        return yield* Effect.flip((yield* CliTokenManager.CloudCliTokenManager).hasCredential);
      });
      assert.instanceOf(
        yield* readError.pipe(provideManager(env, riparianServer({}, []), store)),
        CliTokenManager.CloudCliCredentialReadError,
      );

      const failingStore = Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) =>
          Effect.fail(
            new ServerSecretStore.SecretStoreReadError({ resource: name, cause: "unreadable" }),
          ),
      });
      assert.instanceOf(
        yield* readError.pipe(provideManager(env, riparianServer({}, []), store, failingStore)),
        CliTokenManager.CloudCliCredentialReadError,
      );
    }),
);

it.live("serializes rotation across processes with a file lock, so only one refresh is sent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = new Map<string, Uint8Array>();
      const env = riparianEnv(RIPARIAN_A);
      let refreshes = 0;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          refreshes++;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(riparianGrant(refreshes).body), { status: 200 }),
          );
        }),
      );
      const config = yield* ServerConfig.ServerConfig;
      // Two managers, as the CLI and the background service would build, sharing one home.
      const manager = Effect.gen(function* () {
        return yield* (yield* CliTokenManager.CloudCliTokenManager).getExisting;
      }).pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        provideManager(env, http, store),
      );
      yield* Effect.gen(function* () {
        yield* (yield* CliTokenManager.CloudCliTokenManager).store({
          accessToken: "relay-jwt-0",
          refreshToken: "rip_drt_0",
          expiresAtEpochMs: 0,
        });
      }).pipe(provideManager(env, http, store));
      // The second runs while the first holds the lock mid-rotation.
      const first = yield* manager.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* manager.pipe(Effect.forkChild);
      yield* Deferred.succeed(release, undefined);
      const [firstToken, secondToken] = [yield* Fiber.join(first), yield* Fiber.join(second)];
      assert.equal(refreshes, 1);
      assert.equal(Option.getOrThrow(firstToken).refreshToken, "rip_drt_1");
      assert.equal(Option.getOrThrow(secondToken).refreshToken, "rip_drt_1");
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "cli-token-lock-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  ),
);

it.effect("signs in interactively with the device flow; Enter opens the approval page", () =>
  Effect.gen(function* () {
    const store = new Map<string, Uint8Array>();
    const requests: Array<RecordedJsonRequest> = [];
    const launched: Array<string> = [];
    const http = riparianServer(
      {
        [`${RIPARIAN_A}/api/v1/auth/device/start`]: [
          {
            status: 200,
            body: {
              device_code: "rip_dev_1",
              user_code: "BCDF-GHJK",
              verification_uri: `${RIPARIAN_A}/auth/device`,
              verification_uri_complete: `${RIPARIAN_A}/auth/device?user_code=BCDF-GHJK`,
              expires_in: 600,
              interval: 5,
            },
          },
        ],
        [`${RIPARIAN_A}/api/v1/auth/device/token`]: [
          problemReply(400, "authorization_pending"),
          riparianGrant(1),
        ],
      },
      requests,
    );
    const keys = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
    yield* Queue.offer(keys, {
      input: Option.none(),
      key: { name: "return", ctrl: false, meta: false, shift: false },
    });
    const layer = CliTokenManager.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          memorySecrets(store),
          Layer.mock(ExternalLauncher.ExternalLauncher)({
            launchBrowser: (url) => Effect.sync(() => void launched.push(url)),
          }),
          Layer.mock(Terminal.Terminal)({
            "~effect/Terminal": "~effect/Terminal",
            readInput: Effect.succeed(keys),
          }),
          NodeCrypto.layer,
        ),
      ),
      Layer.provideMerge(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: riparianEnv(RIPARIAN_A) })),
      ),
    );
    const fiber = yield* Effect.gen(function* () {
      return yield* (yield* CliTokenManager.CloudCliTokenManager).get;
    }).pipe(Effect.provide(layer), Effect.forkChild);
    for (let second = 0; second < 15; second++) {
      yield* TestClock.adjust(Duration.seconds(1));
    }
    const result = yield* Fiber.join(fiber);
    assert.equal(result._tag, "Authorized");
    assert.deepEqual(launched, [`${RIPARIAN_A}/auth/device?user_code=BCDF-GHJK`]);
    assert.isTrue(requests.every((r) => r.url.startsWith(RIPARIAN_A)));
    assert.equal(storedTokens(store)[0]?.token.refreshToken, "rip_drt_1");
  }),
);
