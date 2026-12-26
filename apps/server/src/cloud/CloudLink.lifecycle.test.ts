// oxlint-disable t3code/no-mock-soup-in-tests -- pre-existing Riparian fork revocation tests using stub service layers
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as RelayClient from "@t3tools/shared/relayClient";
import {
  decodeRelayJwt,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_REQUEST_TYP,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as NetAddress from "effect/net/NetAddress";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfigModule from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { writeServiceState } from "../serviceLauncher.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  type ServiceUpdateRecord,
} from "./serviceProtocol.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as HeldHooksWaker from "../relay/HeldHooksWaker.ts";
import {
  CLOUD_CLI_DESIRED_LINK_SECRET,
  CLOUD_CLI_RECONCILED_ENDPOINT_SECRET,
  CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET,
} from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import {
  RelayEnvironmentLinkProofPayload,
  RelayManagedEndpointRecoveryProofPayload,
  RelayManagedEndpointRecoveryRegistrationRequest,
  RelayManagedEndpointRecoveryRequest,
} from "@t3tools/contracts/relay";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_HOST_REQUEST_SECRET,
  CLOUD_LINK_REVOKED,
  CLOUD_LINK_REVOKED_CONFIRMED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  decodeRuntimeConfig,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  readRelayConnection,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import { consumeCloudReplayGuards } from "./CloudLink.ts";
import { managedTunnelStartupAction } from "./managedTunnelStartup.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const idleHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const decodeManagedTunnelRecoveryRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayManagedEndpointRecoveryRegistrationRequest),
);
const decodeManagedTunnelRecovery = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayManagedEndpointRecoveryRequest),
);

describe("consumeCloudReplayGuards", () => {
  it.effect("reports already-created guards as replay conflicts", () =>
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.create("cloud-jti", new Uint8Array());
      const consumed = yield* consumeCloudReplayGuards({
        secrets,
        names: ["cloud-jti", "cloud-nonce"],
        value: new Uint8Array(),
      });

      expect(consumed).toBe(false);
    }).pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(
            ServerConfigModule.layerTest("/", { prefix: "t3-cloud-replay-guard-test-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
        ),
      ),
    ),
  );
});

const unusedSecretStoreOperation = () => Effect.die("unused in CloudLink lifecycle test");
const idleAwarenessRelay: AgentAwarenessRelay.AgentAwarenessRelay["Service"] = {
  requestCatchUp: () => Effect.void,
  forgetLink: Effect.void,
  publishThread: () => Effect.void,
  drain: Effect.void,
  start: () => Effect.void,
};

describe("releaseManagedTunnelOnShutdown", () => {
  const cliToken: CliTokenManager.PersistedToken = {
    accessToken: "cli-access-token",
    refreshToken: "cli-refresh-token",
    expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
  };

  function makeMemorySecretStore(initial: Iterable<readonly [string, string]> = []) {
    const values = new Map<string, Uint8Array>(
      Array.from(initial, ([name, value]) => [name, new TextEncoder().encode(value)] as const),
    );
    const store: ServerSecretStore.ServerSecretStore["Service"] = {
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      create: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      getOrCreateRandom: (name, byteLength) =>
        Effect.sync(() => {
          const existing = values.get(name);
          if (existing !== undefined) return existing;
          const created = new Uint8Array(byteLength);
          globalThis.crypto.getRandomValues(created);
          values.set(name, created);
          return created;
        }),
      remove: (name) =>
        Effect.sync(() => {
          values.delete(name);
        }),
    };
    return { store, values };
  }

  const writeLauncherState = (update: ServiceUpdateRecord) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const config = yield* ServerConfigModule.ServerConfig;
      const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "0.0.30",
          update,
        }),
      );
    });

  function makeReleaseHarness(
    secrets: Iterable<readonly [string, string]> = [],
    options: {
      readonly onRequest?: () => Effect.Effect<void>;
      readonly respond?: () => Response;
      readonly address?: HttpServer.HttpServer["Service"]["address"];
      readonly forgetAwarenessLink?: Effect.Effect<void>;
      readonly wrapStore?: (
        store: ServerSecretStore.ServerSecretStore["Service"],
      ) => ServerSecretStore.ServerSecretStore["Service"];
    } = {},
  ) {
    const memory = makeMemorySecretStore(secrets);
    const { values } = memory;
    const store = options.wrapStore?.(memory.store) ?? memory.store;
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const layerSecrets = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        store
          .set("cloud-cli-oauth-token", new TextEncoder().encode(JSON.stringify(cliToken)))
          .pipe(Effect.as(store)),
      );
      const layerManagedPolicy = ManagedPolicy.layerTest();
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push(request);
          }).pipe(
            Effect.andThen(options.onRequest?.() ?? Effect.void),
            Effect.andThen(
              Effect.sync(() =>
                HttpClientResponse.fromWeb(
                  request,
                  options.respond?.() ?? Response.json({ ok: true }),
                ),
              ),
            ),
          ),
        ),
      );
      const layerEndpointRuntime = Layer.succeed(
        ManagedEndpointRuntime.CloudManagedEndpointRuntime,
        ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
          applyConfig: (config) =>
            Effect.sync(() => {
              applyConfigCalls.push(config);
              return config === null
                ? ({
                    status: "disabled",
                  } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus)
                : ({
                    status: "running",
                    providerKind: "cloudflare_tunnel",
                    pid: 123,
                  } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus);
            }),
          recoveryRequests: Stream.empty,
          requestRecovery: () => Effect.void,
          restartConnector: () => Effect.succeed(false),
          drainPendingInstall: Effect.void,
          tunnelConnected: Stream.empty,
          tunnelWanted: Stream.empty,
          inspectConnector: Effect.succeed(null),
          readinessChanged: Stream.empty,
          withLinkStateLock: (effect) => effect,
        }),
      );
      const layerPlatform = Layer.mergeAll(
        ServerConfigModule.layerTest("/", { prefix: "t3-http-release-test-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
        ),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
        ),
      );
      const layerHarnessDeps = Layer.mergeAll(
        layerPlatform,
        layerEndpointRuntime,
        layerSecrets,
        layerHttpClient,
        Layer.succeed(HttpServer.HttpServer, {
          ...idleHttpServer,
          address: options.address ?? idleHttpServer.address,
        }),
        Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
            getDescriptor: Effect.succeed({
              environmentId: EnvironmentId.make("env_123"),
              label: "Test environment",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          }),
        ),
      );
      const layerCloudLink = CloudLink.layerWithAwarenessCatchUp(
        undefined,
        options.forgetAwarenessLink,
      ).pipe(
        Layer.provide(EnvironmentKeys.layer),
        Layer.provide(layerManagedPolicy),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provide(ConnectReachability.layer),
        Layer.provide(CliTokenManager.layer),
        Layer.provide(ExternalLauncher.layer),
        Layer.provide(
          EnvironmentAuth.layer.pipe(
            Layer.provide(layerManagedPolicy),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(ServerEnvironment.layerIdentity),
          ),
        ),
        Layer.provideMerge(layerHarnessDeps),
      );
      return effect.pipe(Effect.provide(layerCloudLink), Effect.scoped);
    };
    return { store, values, applyConfigCalls, requests, run };
  }

  it.effect.each([{ direction: "ahead", skewSeconds: 600 }])(
    "signs a link proof accepted at relay time when the host clock is $direction",
    ({ skewSeconds }) => {
      const { store, run } = makeReleaseHarness();
      const relayNow = 1_800_000_000;

      return Effect.gen(function* () {
        yield* TestClock.setTime((relayNow + skewSeconds) * 1_000);
        yield* Effect.gen(function* () {
          const relayIssuer = "https://relay.example.test";
          const relayKeys = yield* EnvironmentKeys.getOrCreateEnvironmentKeyPairFromSecretStore(
            makeMemorySecretStore().store,
          );
          const challenge = yield* signRelayJwt({
            privateKey: relayKeys.privateKey,
            typ: "t3-link-challenge+jwt",
            payload: {
              kind: "environment_link_challenge",
              iss: relayIssuer,
              aud: relayIssuer,
              sub: "user-123",
              jti: "challenge-jti",
              iat: relayNow,
              exp: relayNow + 300,
              notificationsEnabled: true,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: false,
            },
          });
          const link = yield* CloudLink.CloudLink;
          const proof = yield* link.linkProof({
            challenge,
            relayIssuer,
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773",
              providerKind: "manual",
            },
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
          });
          const environmentKeys =
            yield* EnvironmentKeys.getOrCreateEnvironmentKeyPairFromSecretStore(store);
          yield* TestClock.setTime(relayNow * 1_000);
          const verified = yield* verifyRelayJwt(RelayEnvironmentLinkProofPayload, {
            publicKey: environmentKeys.publicKey,
            token: proof,
            typ: RELAY_LINK_PROOF_TYP,
            issuer: "t3-env:env_123",
            audience: relayIssuer,
          });

          expect(verified).toMatchObject({
            iat: relayNow,
            exp: relayNow + 300,
            challenge,
            environmentId: "env_123",
            scopes: ["agent_activity_notifications"],
            mintKeyAlgorithms: ["EdDSA", "ML-DSA-65"],
          });
        }).pipe(run);
      });
    },
  );

  const linkSecrets = [
    [RELAY_URL_SECRET, "https://relay.example.test"],
    [CLOUD_LINKED_USER_ID, "user-123"],
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
  ] as const;
  const tunnelConfig = {
    providerKind: "cloudflare_tunnel",
    connectorToken: "existing-token",
    tunnelId: "existing-tunnel",
  } as const;
  const tunnelSecret = [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(tunnelConfig)] as const;
  const confirmedOriginSecret = [
    CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
    JSON.stringify({
      config: tunnelConfig,
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    }),
  ] as const;
  const cloudMintPublicKey =
    "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqZ2u2LjMoAyG2QTHXmITJ9w6RzZtVUAv394XCcPV0zE=\n-----END PUBLIC KEY-----";

  const managedLinkSecrets = [
    [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
    [CLOUD_ENDPOINT_CONFIRMED_ORIGIN, "confirmed-origin"],
    [RELAY_URL_SECRET, "https://relay.example.test"],
    [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
  ] as const;

  it.effect("does not recreate a link that was unlinked while startup registration retried", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(managedLinkSecrets);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;

      values.delete(CLOUD_CLI_DESIRED_LINK_SECRET);

      expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("stops the connector, releases the relay tunnel, and drops the dead token", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(managedLinkSecrets);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      expect(applyConfigCalls).toEqual([null]);
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.method).toBe("DELETE");
      expect(request.url).toBe(
        "https://relay.example.test/v1/client/environment-links/env_123/tunnel",
      );
      expect(request.headers.authorization).toBe("Bearer cli-access-token");
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
      expect(values.has(CLOUD_ENDPOINT_CONFIRMED_ORIGIN)).toBe(false);
    }).pipe(run);
  });

  it.effect("leaves the tunnel of a web/mobile-installed link untouched", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
    ]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(run);
  });

  it.effect("keeps the tunnel when shutdown hands off to a pending update", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(managedLinkSecrets);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* writeLauncherState({
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      });

      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(run);
  });

  it.effect("registers an existing tunnel and starts the confirmed connector", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([tunnelSecret, ...linkSecrets], {
      respond: () => Response.json({ status: "ready" }),
    });

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toMatchObject({
        status: "ready",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url).toBe(
        "https://relay.example.test/v1/environments/env_123/tunnel/recovery",
      );
      expect(requests[0]?.headers.authorization).toBe("Bearer environment-credential");
      const body = requests[0]?.body;
      expect(body?._tag).toBe("Uint8Array");
      if (body?._tag === "Uint8Array") {
        expect(
          yield* decodeManagedTunnelRecoveryRegistration(new TextDecoder().decode(body.body)),
        ).toMatchObject({
          cloudUserId: "user-123",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        });
      }
      expect(applyConfigCalls).toHaveLength(1);
    }).pipe(run);
  });

  it.effect("registers and starts a managed tunnel at the bound IPv6 loopback address", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([], {
      address: NetAddress.inetAddressFromIpStringUnsafe("::1", 4884),
      respond: () => Response.json({ status: "ready" }),
    });

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-123",
          environmentCredential: "environment-credential",
          cloudMintPublicKey,
          endpointRuntime: tunnelConfig,
        }),
      ).toMatchObject({ ok: true, endpointRuntimeStatus: { status: "running" } });
      expect(requests).toHaveLength(1);
      const body = requests[0]!.body;
      if (body._tag !== "Uint8Array") throw new Error("Expected a JSON recovery request");
      expect(
        yield* decodeManagedTunnelRecoveryRegistration(new TextDecoder().decode(body.body)),
      ).toMatchObject({
        origin: { localHttpHost: "[::1]", localHttpPort: 4884 },
      });
      expect(applyConfigCalls).toEqual([null, tunnelConfig]);
    }).pipe(run);
  });

  it.effect("marks a link the relay rejects as revoked without dropping or replacing it", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [tunnelSecret, ...linkSecrets, [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"]],
      {
        respond: () =>
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "not_authorized",
              traceId: "trace-revoked",
            },
            { status: 401 },
          ),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toEqual({
        status: "revoked",
      });
      expect((yield* link.linkState()).linkRevoked).toBe(true);

      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
      expect(values.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)).toBe(true);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(run);
  });

  it.effect("keeps a newer link's revoked flag when a stale recovery succeeds", () => {
    const cfg = '{"providerKind":"cloudflare_tunnel","connectorToken":"t","tunnelId":"old"}';
    const { values, applyConfigCalls, run } = makeReleaseHarness(
      [
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, cfg],
        [RELAY_URL_SECRET, "https://relay.example.test"],
        [CLOUD_LINKED_USER_ID, "user-123"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
      ],
      {
        onRequest: () =>
          Effect.sync(() => {
            values.set(
              RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
              new TextEncoder().encode("new-credential"),
            );
            values.set(CLOUD_LINK_REVOKED, new TextEncoder().encode("true"));
          }),
        respond: () => Response.json({ status: "ready" }),
      },
    );
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const result = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773");
      expect(result).toEqual({ status: "superseded" });
      expect(values.has(CLOUD_LINK_REVOKED)).toBe(true);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect.each([
    {
      name: "replaces a revoked link to another account",
      revoked: true,
      startup: false,
      cloudUserId: "user-456",
    },
    {
      name: "replaces a revoked link to the same account",
      revoked: true,
      startup: false,
      cloudUserId: "user-123",
    },
    {
      name: "replaces a revoked link after a partial drop removed its user id",
      revoked: true,
      startup: false,
      cloudUserId: "user-456",
      partialDrop: true,
    },
    {
      name: "rejects switching an active link to another account",
      revoked: false,
      startup: false,
      cloudUserId: "user-456",
    },
    {
      name: "keeps a revoked link when startup links another account",
      revoked: true,
      startup: true,
      cloudUserId: "user-456",
    },
  ])("$name", ({ revoked, startup, cloudUserId, partialDrop }) => {
    let awarenessLinkForgets = 0;
    const { values, run } = makeReleaseHarness(
      [
        [RELAY_URL_SECRET, "https://relay.example.test"],
        ...(partialDrop ? [] : [[CLOUD_LINKED_USER_ID, "user-123"] as const]),
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
        ...(revoked ? [[CLOUD_LINK_REVOKED, "true"] as const] : []),
        [CLOUD_CLI_DESIRED_LINK_SECRET, startup ? "publish_only" : "managed"],
      ],
      {
        forgetAwarenessLink: Effect.sync(() => {
          awarenessLinkForgets += 1;
        }),
        respond: () =>
          Response.json({
            challenge: "challenge-1",
            expiresAt: "2099-01-01T00:00:00.000Z",
            ok: true,
            cloudUserId: "user-456",
            environmentId: "env_123",
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773",
              providerKind: "manual",
            },
            endpointRuntime: null,
            relayIssuer: "https://relay.example.test",
            environmentCredential: "fresh-credential",
            cloudMintPublicKey,
          }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect((yield* link.linkState()).linkRevoked).toBe(revoked && !partialDrop);
      const relink = Effect.gen(function* () {
        if (startup) {
          yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773");
        } else {
          yield* link.applyRelayConfig({
            relayUrl: "https://relay.example.test",
            cloudUserId,
            environmentCredential: "fresh-credential",
            cloudMintPublicKey,
            endpointRuntime: null,
          });
        }
      });
      const result = yield* relink.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
          ),
        ),
        Effect.flip,
        Effect.option,
      );
      if (revoked && !startup) {
        expect(result).toEqual(Option.none());
        expect(yield* link.linkState()).toMatchObject({
          linked: true,
          linkRevoked: false,
          cloudUserId,
        });
        expect(new TextDecoder().decode(values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET))).toBe(
          "fresh-credential",
        );
        expect(values.has(CLOUD_CLI_DESIRED_LINK_SECRET)).toBe(cloudUserId === "user-123");
        expect(awarenessLinkForgets).toBe(1);
      } else {
        expect(Option.getOrThrow(result)).toBeInstanceOf(CloudLink.CloudLinkAccountMismatchError);
        expect(yield* link.linkState()).toMatchObject({
          cloudUserId: "user-123",
          linkRevoked: revoked,
        });
        expect(values.has(CLOUD_CLI_DESIRED_LINK_SECRET)).toBe(true);
        expect(awarenessLinkForgets).toBe(0);
      }
    }).pipe(run);
  });

  it.effect("a relink that fails partway leaves the machine unlinked, not half replaced", () => {
    let storageFails = true;
    const { values, run } = makeReleaseHarness(
      [
        [RELAY_URL_SECRET, "https://relay.example.test"],
        [CLOUD_LINKED_USER_ID, "user-123"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
      ],
      {
        wrapStore: (store) => ({
          ...store,
          set: (name, value) =>
            storageFails && name === RELAY_ENVIRONMENT_CREDENTIAL_SECRET
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: "disk full",
                  }),
                )
              : store.set(name, value),
        }),
      },
    );
    // Relay changes roll back to the previous link in RA Code; same-relay renewals clear on failure.
    const config = {
      relayUrl: "https://relay.example.test",
      cloudUserId: "user-123",
      environmentCredential: "fresh-credential",
      cloudMintPublicKey:
        "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqZ2u2LjMoAyG2QTHXmITJ9w6RzZtVUAv394XCcPV0zE=\n-----END PUBLIC KEY-----",
      endpointRuntime: null,
    };
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* Effect.flip(link.applyRelayConfig(config));
      expect(yield* link.linkState()).toMatchObject({ linked: false });
      // The old credential must not outlive the URL it belonged to.
      expect(values.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)).toBe(false);

      storageFails = false;
      yield* link.applyRelayConfig(config);
      expect(yield* link.linkState()).toMatchObject({ linked: true, relayUrl: config.relayUrl });
    }).pipe(run);
  });

  it.effect(
    "starts a connector with a marker for the current origin without contacting relay",
    () => {
      const { applyConfigCalls, requests, run } = makeReleaseHarness([
        tunnelSecret,
        confirmedOriginSecret,
      ]);

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        expect(yield* link.startManagedTunnelIfOriginConfirmed("http://127.0.0.1:3773")).toBe(true);
        expect(applyConfigCalls).toEqual([tunnelConfig]);
        expect(requests).toEqual([]);
      }).pipe(run);
    },
  );

  it.effect.each([
    { name: "missing", marker: [], origin: "http://127.0.0.1:3773" },
    { name: "stale", marker: [confirmedOriginSecret], origin: "http://127.0.0.1:4884" },
    { name: "moved-host", marker: [confirmedOriginSecret], origin: "http://[::1]:3773" },
  ])("does not start a connector with a $name origin marker", ({ marker, origin }) => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([tunnelSecret, ...marker]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.startManagedTunnelIfOriginConfirmed(origin)).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(run);
  });

  // regression: an unconfirmed fallback published whatever held the confirmed origin's old port
  it.effect("has no mode that starts the stored connector without a confirmed origin", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([tunnelSecret]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.startManagedTunnelIfOriginConfirmed(
          "http://127.0.0.1:3773",
          // @ts-expect-error the unconfirmed mode is gone; the relay's ingress could target anything
          { requireConfirmedOrigin: false },
        ),
      ).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(run);
  });

  it.effect("requests startup recovery for a legacy config without a recorded tunnel ID", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"token"}',
      ],
      ...linkSecrets,
    ]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const registration = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773");
      expect(registration).toEqual({
        status: "recovery_required",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(
        managedTunnelStartupAction({
          wantsCliLink: false,
          registration,
        }),
      ).toEqual({
        action: "request_recovery",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("recovers a web-linked tunnel and clears its revoked mark", () => {
    const oldConfig =
      '{"providerKind":"cloudflare_tunnel","connectorToken":"old-token","tunnelId":"old-tunnel"}';
    const nextConfig = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "new-token",
      tunnelId: "new-tunnel",
    } as const;
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, oldConfig], ...linkSecrets, [CLOUD_LINK_REVOKED, "true"]],
      {
        respond: () =>
          Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: nextConfig,
          }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.recoverManagedTunnel("http://127.0.0.1:3773", undefined, { dnsMissing: true }),
      ).toBe(true);
      expect(requests).toHaveLength(1);
      const body = requests[0]!.body;
      if (body._tag !== "Uint8Array") return expect.fail("expected a JSON body");
      const { proof } = yield* decodeManagedTunnelRecovery(new TextDecoder().decode(body.body));
      const { publicKey } = yield* EnvironmentKeys.getOrCreateEnvironmentKeyPairFromSecretStore(
        yield* ServerSecretStore.ServerSecretStore,
      );
      // Only this signed claim makes the relay replace its stored DNS record.
      expect(
        yield* verifyRelayJwt(RelayManagedEndpointRecoveryProofPayload, {
          publicKey,
          token: proof,
          typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
          issuer: "t3-env:env_123",
          audience: "https://relay.example.test",
        }),
      ).toMatchObject({ action: "recover", dnsMissing: true });
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url).toBe("https://relay.example.test/v1/environments/env_123/tunnel");
      expect(requests[0]?.headers.authorization).toBe("Bearer environment-credential");
      expect(applyConfigCalls).toEqual([nextConfig]);
      expect(
        Option.getOrNull(
          decodeRuntimeConfig(new TextDecoder().decode(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG))),
        ),
      ).toEqual(nextConfig);
      expect(values.has(CLOUD_LINK_REVOKED)).toBe(false);
    }).pipe(run);
  });

  it.effect("ignores recovery requests for a tunnel that has already been replaced", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"current-token","tunnelId":"current-tunnel"}',
      ],
      ...linkSecrets,
    ]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.recoverManagedTunnel("http://127.0.0.1:3773", {
          providerKind: "cloudflare_tunnel",
          connectorToken: "old-token",
          tunnelId: "old-tunnel",
        }),
      ).toBe(false);
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("reports a recovery relay request only once it contacts the relay", () => {
    const first = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "first-token",
      tunnelId: "first-tunnel",
    } as const;
    const relinked = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "relinked-token",
      tunnelId: "relinked-tunnel",
    } as const;
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(first)], ...linkSecrets],
      {
        onRequest: () =>
          Effect.sync(() => {
            values.set(
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              new TextEncoder().encode(JSON.stringify(relinked)),
            );
          }),
        respond: () =>
          Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: {
              providerKind: "cloudflare_tunnel",
              connectorToken: "recovered-token",
              tunnelId: "recovered-tunnel",
            },
          }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      let relayRequests = 0;
      const onRelayRequest = Effect.sync(() => {
        relayRequests += 1;
      });
      const recover = (config: typeof first | typeof relinked) =>
        link.recoverManagedTunnel("http://127.0.0.1:3773", config, { onRelayRequest });

      expect(yield* recover(relinked)).toBe(false);
      expect(relayRequests).toBe(0);
      expect(requests).toHaveLength(0);

      expect(yield* recover(first)).toBe(false);
      expect(relayRequests).toBe(1);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect.each([
    {
      status: 401,
      body: {
        _tag: "RelayAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_bearer",
        traceId: "trace-revoked",
      },
      rejection: "unauthorized",
    },
  ])("preserves a permanent $status relay recovery failure", ({ status, body, rejection }) => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"], ...linkSecrets],
      {
        respond: () => Response.json(body, { status }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3773"));

      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection });
      expect(CloudLink.shouldRetryCloudLink(error)).toBe(false);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("retries a relay link proof rejected as expired", () => {
    const { run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"], ...linkSecrets],
      {
        respond: () =>
          Response.json(
            {
              _tag: "RelayEnvironmentLinkProofExpiredError",
              code: "environment_link_proof_expired",
              traceId: "trace-expired",
            },
            { status: 401 },
          ),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3773"));

      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
      expect(error.message).toContain("Trace ID: trace-expired");
      expect(CloudLink.shouldRetryCloudLink(error)).toBe(true);
    }).pipe(run);
  });
});

describe("checkLinkStatus and revocation invariants", () => {
  const cloudMintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });

  const makeRealAuthCloudHarness = (options: {
    readonly initialSecrets?: Iterable<readonly [string, string]>;
    readonly onHttpRequest?: (
      request: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<Response, HttpClientError.HttpClientError>;
    readonly onSecretCreate?: (name: string) => Effect.Effect<void>;
    readonly onSecretSet?: (
      name: string,
    ) => Effect.Effect<void, ServerSecretStore.SecretStorePersistError>;
    readonly onApplyConfig?: (
      config: Parameters<
        ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]["applyConfig"]
      >[0],
    ) => Effect.Effect<ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus>;
    readonly connector?: ManagedEndpointRuntime.ConnectorFacts;
    readonly failRevokeCloudConnectAccess?: () => boolean;
    readonly requireConnectDeviceApproval?: boolean;
    readonly env?: Readonly<Record<string, string>>;
  }) => {
    const values = new Map<string, Uint8Array>(
      Array.from(
        options.initialSecrets ?? [],
        ([name, value]) => [name, new TextEncoder().encode(value)] as const,
      ),
    );
    const store: ServerSecretStore.ServerSecretStore["Service"] = {
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }).pipe(Effect.andThen(options.onSecretSet?.(name) ?? Effect.void)),
      create: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }).pipe(Effect.andThen(options.onSecretCreate?.(name) ?? Effect.void)),
      getOrCreateRandom: (name, byteLength) =>
        Effect.sync(() => {
          const existing = values.get(name);
          if (existing !== undefined) return existing;
          const bytes = new Uint8Array(byteLength);
          bytes.fill(7);
          values.set(name, bytes);
          return bytes;
        }),
      remove: (name) =>
        Effect.sync(() => {
          values.delete(name);
        }),
    };
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const applyConfigCalls: Array<unknown> = [];

    const layer = Layer.unwrap(
      Effect.gen(function* () {
        // Real non-reentrant Semaphore(1): catches any self-deadlock on withLinkStateLock.
        const linkStateLock = yield* Semaphore.make(1);
        const baseStorage = Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Layer.succeed(ServerSecretStore.ServerSecretStore, store),
          ServerEnvironment.layerIdentity,
          ManagedPolicy.layerTest(),
          ServerSettings.ServerSettingsService.layerTest(
            options.requireConnectDeviceApproval === undefined
              ? undefined
              : { requireConnectDeviceApproval: options.requireConnectDeviceApproval },
          ),
        ).pipe(
          Layer.provideMerge(ServerConfigModule.layerTest("/", { prefix: "t3-link-status-test-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
        );
        const rawAuthLayer = EnvironmentAuth.layer.pipe(Layer.provideMerge(baseStorage));
        const authLayer = options.failRevokeCloudConnectAccess
          ? Layer.effect(
              EnvironmentAuth.EnvironmentAuth,
              Effect.gen(function* () {
                const auth = yield* EnvironmentAuth.EnvironmentAuth;
                return EnvironmentAuth.EnvironmentAuth.of({
                  ...auth,
                  revokeCloudConnectAccess: () =>
                    options.failRevokeCloudConnectAccess?.()
                      ? Effect.fail(
                          new EnvironmentAuth.ServerAuthSessionRevocationError({
                            cause: new Error("sqlite busy"),
                          }),
                        )
                      : auth.revokeCloudConnectAccess(),
                });
              }),
            ).pipe(Layer.provideMerge(rawAuthLayer))
          : rawAuthLayer;
        return CloudLink.layer.pipe(
          Layer.provide(EnvironmentKeys.layer),
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- RIP-180 revocation tests stub reachability and CLI tokens around a real CloudLink.
            Layer.mock(ConnectReachability.ConnectReachability)({
              latest: () => Effect.succeedNone,
            }),
          ),
          Layer.provide(Layer.succeed(AgentAwarenessRelay.AgentAwarenessRelay, idleAwarenessRelay)),
          Layer.provide(
            Layer.succeed(
              CliTokenManager.CloudCliTokenManager,
              CliTokenManager.CloudCliTokenManager.of({
                get: unusedSecretStoreOperation(),
                getExisting: Effect.succeedSome({
                  accessToken: "cli-access-token",
                  refreshToken: "cli-refresh-token",
                  expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                }),
                hasCredential: unusedSecretStoreOperation(),
                store: () => unusedSecretStoreOperation(),
                clear: unusedSecretStoreOperation(),
              }),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ServerEnvironment.ServerEnvironment,
              ServerEnvironment.ServerEnvironment.of({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
                getDescriptor: Effect.succeed({
                  environmentId: EnvironmentId.make("env_123"),
                  label: "Test environment",
                  platform: { os: "linux", arch: "x64" },
                  serverVersion: "0.0.0-test",
                  capabilities: { repositoryIdentity: true },
                }),
              }),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ManagedEndpointRuntime.CloudManagedEndpointRuntime,
              ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
                applyConfig: (config) => {
                  applyConfigCalls.push(config);
                  return options.onApplyConfig
                    ? options.onApplyConfig(config)
                    : Effect.succeed(
                        config === null
                          ? ({ status: "disabled" } as const)
                          : ({
                              status: "running",
                              providerKind: "cloudflare_tunnel",
                              pid: 456,
                            } as const),
                      );
                },
                recoveryRequests: Stream.empty,
                requestRecovery: () => Effect.void,
                restartConnector: () => Effect.succeed(false),
                drainPendingInstall: Effect.void,
                tunnelConnected: Stream.empty,
                tunnelWanted: Stream.empty,
                inspectConnector: Effect.succeed(options.connector ?? null),
                readinessChanged: Stream.empty,
                withLinkStateLock: linkStateLock.withPermits(1),
              }),
            ),
          ),
          Layer.provide(Layer.succeed(HttpServer.HttpServer, idleHttpServer)),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() => {
                  requests.push(request);
                }).pipe(
                  Effect.andThen(
                    options.onHttpRequest
                      ? options.onHttpRequest(request)
                      : Effect.succeed(Response.json({ ok: true })),
                  ),
                  Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
                ),
              ),
            ),
          ),
          Layer.provideMerge(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_RELAY_URL: "https://relay.example.test", ...options.env },
              }),
            ),
          ),
          Layer.provideMerge(authLayer),
        );
      }),
    );

    return { layer, values, requests, applyConfigCalls };
  };

  const makeMintProof = (input: {
    readonly jti: string;
    readonly nonce: string;
    readonly clientJkt: string;
    readonly cloudUserId?: string;
  }) =>
    signRelayJwt({
      privateKey: cloudMintKeys.privateKey,
      typ: RELAY_MINT_REQUEST_TYP,
      payload: {
        iss: "https://relay.example.test",
        aud: "t3-env:env_123",
        sub: input.cloudUserId ?? "user-123",
        jti: input.jti,
        iat: 0,
        exp: 300,
        environmentId: "env_123",
        clientProofKeyThumbprint: input.clientJkt,
        cnf: { jkt: input.clientJkt },
        nonce: input.nonce,
        scope: ["environment:connect"],
      },
    }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));

  const linkedSecrets = () =>
    [
      [RELAY_URL_SECRET, "https://relay.example.test/"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "env-cred-1"],
      [CLOUD_MINT_PUBLIC_KEY, cloudMintKeys.publicKey],
    ] as const;

  it.effect(
    "skips network probe when idle, probes when cloud-connect session or awaiting-approval grant exists, and revokes on confirmed 401",
    () => {
      let nextResponse: () => Response = () => Response.json({ ok: true });
      const harness = makeRealAuthCloudHarness({
        initialSecrets: linkedSecrets(),
        requireConnectDeviceApproval: true,
        onHttpRequest: () => Effect.sync(nextResponse),
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const grants = yield* PairingGrantStore.PairingGrantStore;

        // Idle gate: no cloud-connect sessions or grants -> zero HTTP requests.
        const localSession = yield* sessions.issue({ subject: "one-time-token" });
        const regularLink = yield* auth.createPairingLink({ label: "Local phone" });
        expect(yield* auth.hasActiveCloudConnectAccess()).toBe(false);
        expect(yield* link.checkLinkStatus()).toEqual({ status: "idle" });
        expect(harness.requests).toHaveLength(0);

        // Mint an awaiting-approval cloud-connect grant -> active access triggers read-only GET probe.
        const pendingConnect = yield* auth.issueConnectCredential({
          proofKeyThumbprint: "pending-device-jkt",
          requireApproval: true,
        });
        expect(yield* auth.hasActiveCloudConnectAccess()).toBe(true);
        expect(yield* link.checkLinkStatus()).toEqual({ status: "active" });
        expect(harness.requests).toHaveLength(1);
        expect(harness.requests[0]?.method).toBe("GET");
        expect(harness.requests[0]?.url).toBe(
          "https://relay.example.test/v1/environments/env_123/link",
        );
        expect(harness.requests[0]?.headers.authorization).toBe("Bearer env-cred-1");

        // Also issue an active cloud-connect session + an immediate unspent cloud-connect grant.
        const connectSession = yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "active-device-jkt",
          ttl: Duration.hours(1),
        });
        const immediateConnect = yield* auth.issueConnectCredential({
          proofKeyThumbprint: "immediate-device-jkt",
          requireApproval: false,
        });

        // Relay confirms revocation with 401 RelayAuthInvalidError (invalid_bearer).
        nextResponse = () =>
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-confirmed-revoke",
            },
            { status: 401 },
          );
        expect(yield* link.checkLinkStatus()).toEqual({ status: "revoked" });
        expect(new TextDecoder().decode(harness.values.get(CLOUD_LINK_REVOKED))).toBe(
          CLOUD_LINK_REVOKED_CONFIRMED,
        );
        expect((yield* link.linkState()).linkRevoked).toBe(true);

        // Cloud-connect session and both unspent cloud-connect grants are revoked.
        expect((yield* Effect.flip(sessions.verify(connectSession.token)))._tag).toBe(
          "SessionTokenRevokedError",
        );
        expect(
          (yield* Effect.flip(
            grants.consume(pendingConnect.credential, {
              proofKeyThumbprint: "pending-device-jkt",
            }),
          ))._tag,
        ).toBe("UnavailableBootstrapCredentialError");
        expect(
          (yield* Effect.flip(
            grants.consume(immediateConnect.credential, {
              proofKeyThumbprint: "immediate-device-jkt",
            }),
          ))._tag,
        ).toBe("UnavailableBootstrapCredentialError");
        expect(yield* auth.hasActiveCloudConnectAccess()).toBe(false);

        // Non-cloud-connect session and regular pairing link stay intact.
        expect((yield* sessions.verify(localSession.token)).sessionId).toBe(localSession.sessionId);
        expect((yield* grants.consume(regularLink.credential)).subject).toBe("one-time-token");

        // Subsequent poll runs local cleanup without contacting the relay.
        expect(yield* link.checkLinkStatus()).toEqual({ status: "revoked" });
        expect(harness.requests).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect.each([404, 405] as const)(
    "suppresses polling for 15 minutes on HTTP %i and resets suppression on relink",
    (status) => {
      const harness = makeRealAuthCloudHarness({
        initialSecrets: linkedSecrets(),
        onHttpRequest: () => Effect.succeed(new Response("not found", { status })),
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const sessions = yield* SessionStore.SessionStore;
        yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "device-jkt",
          ttl: Duration.hours(2),
        });

        expect(yield* link.checkLinkStatus()).toEqual({ status: "unsupported" });
        expect(harness.requests).toHaveLength(1);
        expect(harness.values.has(CLOUD_LINK_REVOKED)).toBe(false);

        yield* TestClock.adjust(Duration.minutes(14));
        expect(yield* link.checkLinkStatus()).toEqual({ status: "unsupported" });
        expect(harness.requests).toHaveLength(1);

        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* link.checkLinkStatus()).toEqual({ status: "unsupported" });
        expect(harness.requests).toHaveLength(2);

        // Relinking with a new credential revokes the previous link's sessions and clears
        // unsupported suppression immediately for the new link's sessions.
        yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-123",
          environmentCredential: "env-cred-2",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
        });
        expect(yield* link.checkLinkStatus()).toEqual({ status: "idle" });
        yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "device-jkt-2",
          ttl: Duration.hours(2),
        });
        expect(yield* link.checkLinkStatus()).toEqual({ status: "unsupported" });
        expect(harness.requests).toHaveLength(3);
      }).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())), Effect.scoped);
    },
  );

  it.effect.each([
    { name: "HTTP 500", respond: () => Effect.succeed(new Response("err", { status: 500 })) },
    { name: "HTTP 429", respond: () => Effect.succeed(new Response("slow down", { status: 429 })) },
    {
      name: "unrecognized 401 HTML",
      respond: () => Effect.succeed(new Response("<html>proxy auth</html>", { status: 401 })),
    },
    {
      name: "401 missing_bearer",
      respond: () =>
        Effect.succeed(
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "missing_bearer",
              traceId: "trace-proxy-stripped",
            },
            { status: 401 },
          ),
        ),
    },
    {
      name: "200 with ok=false",
      respond: () => Effect.succeed(Response.json({ ok: false })),
    },
    {
      name: "network failure",
      respond: (request: HttpClientRequest.HttpClientRequest) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error("ECONNRESET"),
            }),
          }),
        ),
    },
  ])("treats $name as unavailable without revoking sessions", ({ respond }) => {
    const harness = makeRealAuthCloudHarness({
      initialSecrets: linkedSecrets(),
      onHttpRequest: respond,
    });

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const sessions = yield* SessionStore.SessionStore;
      const connectSession = yield* sessions.issue({
        subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
        method: "dpop-access-token",
        proofKeyThumbprint: "device-jkt",
        ttl: Duration.hours(1),
      });

      expect(yield* link.checkLinkStatus()).toEqual({ status: "unavailable" });
      expect(harness.values.has(CLOUD_LINK_REVOKED)).toBe(false);
      expect((yield* sessions.verify(connectSession.token)).sessionId).toBe(
        connectSession.sessionId,
      );
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect(
    "guards automatic startup reconciliation when CLOUD_LINK_REVOKED is confirmed while allowing explicit replacement to another account",
    () => {
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [
          ...linkedSecrets(),
          [CLOUD_LINK_REVOKED, CLOUD_LINK_REVOKED_CONFIRMED],
          [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
          [
            CLOUD_ENDPOINT_RUNTIME_CONFIG,
            '{"providerKind":"cloudflare_tunnel","connectorToken":"tok","tunnelId":"tun"}',
          ],
          [
            CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
            '{"config":{"providerKind":"cloudflare_tunnel","connectorToken":"tok","tunnelId":"tun"},"origin":{"localHttpHost":"127.0.0.1","localHttpPort":3773}}',
          ],
        ],
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const sessions = yield* SessionStore.SessionStore;
        const staleSession = yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "stale-jkt",
          ttl: Duration.hours(1),
        });

        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
        expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toEqual({
          status: "revoked",
        });
        expect(yield* link.startManagedTunnelIfOriginConfirmed("http://127.0.0.1:3773")).toBe(
          false,
        );
        expect(yield* link.recoverManagedTunnel("http://127.0.0.1:3773")).toBe(false);
        expect(harness.requests).toHaveLength(0);
        expect(harness.applyConfigCalls).toEqual([]);

        // Explicit replacement to another account succeeds and clears stale cloud-connect sessions.
        yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-456",
          environmentCredential: "env-cred-new",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
        });
        expect(yield* link.linkState()).toMatchObject({
          linked: true,
          linkRevoked: false,
          cloudUserId: "user-456",
        });
        expect((yield* Effect.flip(sessions.verify(staleSession.token)))._tag).toBe(
          "SessionTokenRevokedError",
        );

        // Once active, switching to yet another account is still rejected.
        const mismatch = yield* Effect.flip(
          link.applyRelayConfig({
            relayUrl: "https://relay.example.test",
            cloudUserId: "user-789",
            environmentCredential: "env-cred-other",
            cloudMintPublicKey: cloudMintKeys.publicKey,
            endpointRuntime: null,
          }),
        );
        expect(mismatch).toBeInstanceOf(CloudLink.CloudLinkAccountMismatchError);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect(
    "serializes concurrent mintCredential vs checkLinkStatus/markLinkRevoked under real lock contention",
    () =>
      Effect.gen(function* () {
        // Contention A: mintCredential passes isCloudLinkConfirmedRevoked and holds
        // withLinkStateLock while checkLinkStatus Phase 3 calls markLinkRevoked and blocks on
        // withLinkStateLock. Once mint finishes, markLinkRevoked revokes the just-minted grant.
        const probeInFlightA = yield* Deferred.make<void>();
        const releaseProbeA = yield* Deferred.make<void>();
        const mintInsideLock = yield* Deferred.make<void>();
        const releaseMint = yield* Deferred.make<void>();
        let pausedMintOnce = false;
        const harnessA = makeRealAuthCloudHarness({
          initialSecrets: linkedSecrets(),
          onSecretCreate: (name) => {
            if (!pausedMintOnce && name.startsWith("cloud-mint-jti-")) {
              pausedMintOnce = true;
              return Deferred.succeed(mintInsideLock, undefined).pipe(
                Effect.andThen(Deferred.await(releaseMint)),
              );
            }
            return Effect.void;
          },
          onHttpRequest: () =>
            Deferred.succeed(probeInFlightA, undefined).pipe(
              Effect.andThen(Deferred.await(releaseProbeA)),
              Effect.as(
                Response.json(
                  {
                    _tag: "RelayAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_bearer",
                    traceId: "trace-race-a",
                  },
                  { status: 401 },
                ),
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          const sessions = yield* SessionStore.SessionStore;
          const grants = yield* PairingGrantStore.PairingGrantStore;
          yield* sessions.issue({
            subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
            method: "dpop-access-token",
            proofKeyThumbprint: "existing-jkt",
            ttl: Duration.hours(1),
          });

          const probeFiber = yield* Effect.forkScoped(link.checkLinkStatus());
          yield* Deferred.await(probeInFlightA);

          // Fork mintCredential; it acquires withLinkStateLock, passes the revoked check, and
          // pauses while STILL holding withLinkStateLock.
          const proof = yield* makeMintProof({
            jti: "jti-race-a",
            nonce: "nonce-race-a",
            clientJkt: "new-device-jkt",
          });
          const mintFiber = yield* Effect.forkScoped(link.mintCredential({ proof }));
          yield* Deferred.await(mintInsideLock);

          // Release probe Phase 2 so markLinkRevoked contends on withLinkStateLock while mint holds it.
          yield* Deferred.succeed(releaseProbeA, undefined);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(harnessA.values.has(CLOUD_LINK_REVOKED)).toBe(false);

          // Release mint -> issues grant and releases lock -> markLinkRevoked runs and revokes it.
          yield* Deferred.succeed(releaseMint, undefined);
          const minted = yield* Fiber.join(mintFiber);
          expect(yield* Fiber.join(probeFiber)).toEqual({ status: "revoked" });
          expect(
            (yield* Effect.flip(
              grants.consume(minted.credential, { proofKeyThumbprint: "new-device-jkt" }),
            ))._tag,
          ).toBe("UnavailableBootstrapCredentialError");
        }).pipe(Effect.provide(harnessA.layer), Effect.scoped);

        // Contention B: markLinkRevoked holds withLinkStateLock while mintCredential contends;
        // once markLinkRevoked releases the lock, mintCredential sees confirmed and rejects.
        const revokeInsideLock = yield* Deferred.make<void>();
        const releaseRevoke = yield* Deferred.make<void>();
        let pausedRevokeOnce = false;
        const harnessB = makeRealAuthCloudHarness({
          initialSecrets: linkedSecrets(),
          onSecretSet: (name) => {
            if (!pausedRevokeOnce && name === CLOUD_LINK_REVOKED) {
              pausedRevokeOnce = true;
              return Deferred.succeed(revokeInsideLock, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRevoke)),
              );
            }
            return Effect.void;
          },
          onHttpRequest: () =>
            Effect.succeed(
              Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "trace-race-b",
                },
                { status: 401 },
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          const sessions = yield* SessionStore.SessionStore;
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          yield* sessions.issue({
            subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
            method: "dpop-access-token",
            proofKeyThumbprint: "existing-jkt",
            ttl: Duration.hours(1),
          });

          const probeFiber = yield* Effect.forkScoped(link.checkLinkStatus());
          yield* Deferred.await(revokeInsideLock);

          const proof = yield* makeMintProof({
            jti: "jti-race-b",
            nonce: "nonce-race-b",
            clientJkt: "contending-device-jkt",
          });
          const mintFiber = yield* Effect.forkScoped(link.mintCredential({ proof }));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          yield* Deferred.succeed(releaseRevoke, undefined);
          expect(yield* Fiber.join(probeFiber)).toEqual({ status: "revoked" });
          const rejected = yield* Effect.flip(Fiber.join(mintFiber));
          expect(rejected._tag).toBe("CloudLinkProofRejectedError");
          expect(yield* auth.hasActiveCloudConnectAccess()).toBe(false);
        }).pipe(Effect.provide(harnessB.layer), Effect.scoped);
      }),
  );

  it.effect(
    "keeps tunnel-recovery 401 not_authorized unconfirmed so Cloud-mode clock skew does not revoke sessions or block recovery",
    () => {
      let respondUnauthorized = true;
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [
          ...linkedSecrets(),
          [
            CLOUD_ENDPOINT_RUNTIME_CONFIG,
            '{"providerKind":"cloudflare_tunnel","connectorToken":"tok","tunnelId":"tun"}',
          ],
        ],
        onHttpRequest: () =>
          Effect.succeed(
            respondUnauthorized
              ? Response.json(
                  {
                    _tag: "RelayAuthInvalidError",
                    code: "auth_invalid",
                    reason: "not_authorized",
                    traceId: "trace-clock-skew",
                  },
                  { status: 401 },
                )
              : Response.json({ status: "ready" }),
          ),
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const sessions = yield* SessionStore.SessionStore;
        const connectSession = yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "cloud-device-jkt",
          ttl: Duration.hours(1),
        });

        expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toEqual({
          status: "revoked",
        });
        expect(new TextDecoder().decode(harness.values.get(CLOUD_LINK_REVOKED))).toBe("true");
        // Session stays live and subsequent accepted registration clears the soft mark.
        expect((yield* sessions.verify(connectSession.token)).sessionId).toBe(
          connectSession.sessionId,
        );

        respondUnauthorized = false;
        expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toMatchObject({
          status: "ready",
        });
        expect(harness.values.has(CLOUD_LINK_REVOKED)).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect(
    "keeps CLOUD_LINK_REVOKED durable if explicit relink cleanup fails and wakes stale waiters on fast relink after CLI disconnect",
    () => {
      let failRevoke = true;
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [...linkedSecrets(), [CLOUD_LINK_REVOKED, CLOUD_LINK_REVOKED_CONFIRMED]],
        failRevokeCloudConnectAccess: () => failRevoke,
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const oldSession = yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "old-account-jkt",
          ttl: Duration.hours(1),
        });

        // Failed cleanup during explicit replacement keeps CLOUD_LINK_REVOKED and old secrets intact.
        const err = yield* Effect.flip(
          link.applyRelayConfig({
            relayUrl: "https://relay.example.test",
            cloudUserId: "user-456",
            environmentCredential: "env-cred-456",
            cloudMintPublicKey: cloudMintKeys.publicKey,
            endpointRuntime: null,
          }),
        );
        expect(err._tag).toBe("ServerAuthSessionRevocationError");
        expect(new TextDecoder().decode(harness.values.get(CLOUD_LINK_REVOKED))).toBe(
          CLOUD_LINK_REVOKED_CONFIRMED,
        );
        expect(new TextDecoder().decode(harness.values.get(CLOUD_LINKED_USER_ID))).toBe("user-123");

        // Retry succeeds once cleanup recovers and revokes the old session.
        failRevoke = false;
        yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-456",
          environmentCredential: "env-cred-456",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
        });
        expect((yield* Effect.flip(sessions.verify(oldSession.token)))._tag).toBe(
          "SessionTokenRevokedError",
        );

        // Fast relink after out-of-band CLI disconnect wakes asleep in-memory stream waiters.
        const fastRelinkSession = yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "fast-relink-jkt",
          ttl: Duration.hours(1),
        });
        const waiter = yield* sessions
          .awaitInvalidation(fastRelinkSession.sessionId)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const revokedAtIso = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE auth_sessions
          SET revoked_at = ${revokedAtIso}
          WHERE session_id = ${fastRelinkSession.sessionId}
        `;
        harness.values.delete(CLOUD_LINKED_USER_ID);
        harness.values.delete(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);

        yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-456",
          environmentCredential: "env-cred-789",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
        });
        yield* Fiber.join(waiter);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect("times out a stalled link-status probe response body as unavailable", () => {
    const harness = makeRealAuthCloudHarness({
      initialSecrets: linkedSecrets(),
      onHttpRequest: () =>
        Effect.succeed(
          new Response(
            new ReadableStream({
              start() {
                // Intentionally never enqueue or close to simulate a stalled body.
              },
            }),
            { status: 404 },
          ),
        ),
    });

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const sessions = yield* SessionStore.SessionStore;
      yield* sessions.issue({
        subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
        method: "dpop-access-token",
        proofKeyThumbprint: "stalled-body-jkt",
        ttl: Duration.hours(1),
      });

      const fiber = yield* Effect.forkScoped(link.checkLinkStatus());
      yield* TestClock.adjust(Duration.seconds(11));
      expect(yield* Fiber.join(fiber)).toEqual({ status: "unavailable" });
      expect(harness.values.has(CLOUD_LINK_REVOKED)).toBe(false);
    }).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())), Effect.scoped);
  });

  it.effect(
    "stops a retrying managed-tunnel activation if confirmed revocation lands before retry",
    () =>
      Effect.gen(function* () {
        const firstAttemptStarted = yield* Deferred.make<void>();
        const releaseFirstAttempt = yield* Deferred.make<void>();
        let applyCalls = 0;
        const harness = makeRealAuthCloudHarness({
          initialSecrets: [
            ...linkedSecrets(),
            [
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              '{"providerKind":"cloudflare_tunnel","connectorToken":"tok","tunnelId":"tun"}',
            ],
          ],
          onHttpRequest: (request) =>
            Effect.succeed(
              request.method === "GET"
                ? Response.json(
                    {
                      _tag: "RelayAuthInvalidError",
                      code: "auth_invalid",
                      reason: "invalid_bearer",
                      traceId: "trace-revoke-before-retry",
                    },
                    { status: 401 },
                  )
                : Response.json({ status: "ready" }),
            ),
          onApplyConfig: (config) => {
            if (config === null) {
              return Effect.succeed({ status: "disabled" as const });
            }
            applyCalls += 1;
            if (applyCalls === 1) {
              return Deferred.succeed(firstAttemptStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirstAttempt)),
                Effect.as({
                  status: "failed" as const,
                  providerKind: "cloudflare_tunnel" as const,
                  failure: "not-installed" as const,
                  reason: "installing",
                }),
              );
            }
            return Effect.succeed({
              status: "running" as const,
              providerKind: "cloudflare_tunnel" as const,
              pid: 999,
            });
          },
        });

        yield* Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          const sessions = yield* SessionStore.SessionStore;
          yield* sessions.issue({
            subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
            method: "dpop-access-token",
            proofKeyThumbprint: "retry-jkt",
            ttl: Duration.hours(1),
          });

          const regFiber = yield* Effect.forkScoped(
            link.registerManagedTunnelRecovery("http://127.0.0.1:3773", {
              retryRuntimeFailures: true,
            }),
          );
          yield* Deferred.await(firstAttemptStarted);
          yield* Deferred.succeed(releaseFirstAttempt, undefined);
          // First attempt fails with retryable not-installed; before the 1s retry fires, confirm revoke.
          expect(yield* link.checkLinkStatus()).toEqual({ status: "revoked" });

          yield* TestClock.adjust(Duration.seconds(5));
          expect(yield* Fiber.join(regFiber)).toEqual({ status: "superseded" });
          expect(applyCalls).toBe(1);
          expect(harness.applyConfigCalls.at(-1)).toBeNull();
          expect(harness.values.has(CLOUD_ENDPOINT_CONFIRMED_ORIGIN)).toBe(false);
        }).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())), Effect.scoped);
      }),
  );

  it.effect(
    "clears ManagedEndpointRuntime desired config on confirmed revocation so an in-flight relay-client install does not start a connector",
    () =>
      Effect.gen(function* () {
        const installStarted = yield* Deferred.make<void>();
        const releaseInstall = yield* Deferred.make<void>();
        let installed = false;
        let spawnCalls = 0;
        const availableBinary = {
          status: "available" as const,
          executablePath: "/tmp/cloudflared-pinned",
          source: "managed" as const,
          version: RelayClient.CLOUDFLARED_VERSION,
        };
        const values = new Map<string, Uint8Array>(
          [
            ...linkedSecrets(),
            [
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              '{"providerKind":"cloudflare_tunnel","connectorToken":"tok","tunnelId":"tun"}',
            ],
          ].map(([name, value]) => [name, new TextEncoder().encode(value)] as const),
        );
        const store: ServerSecretStore.ServerSecretStore["Service"] = {
          get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
          set: (name, value) => Effect.sync(() => void values.set(name, value)),
          create: (name, value) => Effect.sync(() => void values.set(name, value)),
          getOrCreateRandom: (name, byteLength) =>
            Effect.sync(() => {
              const existing = values.get(name);
              if (existing !== undefined) return existing;
              const bytes = new Uint8Array(byteLength);
              bytes.fill(9);
              values.set(name, bytes);
              return bytes;
            }),
          remove: (name) => Effect.sync(() => void values.delete(name)),
        };

        const baseStorage = Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Layer.succeed(ServerSecretStore.ServerSecretStore, store),
          ServerEnvironment.layerIdentity,
          ManagedPolicy.layerTest(),
          ServerSettings.ServerSettingsService.layerTest(),
          RelayClientLedger.layerTest,
        ).pipe(
          Layer.provideMerge(
            ServerConfigModule.layerTest("/", { prefix: "t3-install-revoke-test-" }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
        );
        const relayHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.method === "GET"
                  ? Response.json(
                      {
                        _tag: "RelayAuthInvalidError",
                        code: "auth_invalid",
                        reason: "invalid_bearer",
                        traceId: "trace-install-revoke",
                      },
                      { status: 401 },
                    )
                  : Response.json({ status: "ready" }),
              ),
            ),
          ),
        );
        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              spawnCalls += 1;
            }).pipe(Effect.andThen(Effect.die("connector must not spawn after revocation"))),
          ),
        );
        const relayClientLayer = Layer.succeed(
          RelayClient.RelayClient,
          RelayClient.RelayClient.of({
            resolve: Effect.sync(() =>
              installed
                ? availableBinary
                : { status: "missing" as const, version: RelayClient.CLOUDFLARED_VERSION },
            ),
            install: Deferred.succeed(installStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseInstall)),
              Effect.andThen(
                Effect.sync(() => {
                  installed = true;
                  return availableBinary;
                }),
              ),
            ),
            installWithProgress: () => Effect.die("unused"),
            pruneManagedVersions: Effect.void,
          }),
        );

        const realRuntimeLayer = ManagedEndpointRuntime.layer.pipe(
          Layer.provide(spawnerLayer),
          Layer.provide(relayClientLayer),
          Layer.provide(relayHttp),
          Layer.provideMerge(baseStorage),
        );
        const authLayer = EnvironmentAuth.layer.pipe(Layer.provideMerge(realRuntimeLayer));
        const linkLayer = CloudLink.layer.pipe(
          Layer.provide(EnvironmentKeys.layer),
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- RIP-180 revocation tests stub reachability and CLI tokens around a real CloudLink.
            Layer.mock(ConnectReachability.ConnectReachability)({
              latest: () => Effect.succeedNone,
            }),
          ),
          Layer.provide(Layer.succeed(AgentAwarenessRelay.AgentAwarenessRelay, idleAwarenessRelay)),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- RIP-180 revocation tests stub reachability and CLI tokens around a real CloudLink.
          Layer.provide(Layer.mock(CliTokenManager.CloudCliTokenManager)({})),
          Layer.provide(
            Layer.succeed(
              ServerEnvironment.ServerEnvironment,
              ServerEnvironment.ServerEnvironment.of({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
                getDescriptor: Effect.succeed({
                  environmentId: EnvironmentId.make("env_123"),
                  label: "Test environment",
                  platform: { os: "linux", arch: "x64" },
                  serverVersion: "0.0.0-test",
                  capabilities: { repositoryIdentity: true },
                }),
              }),
            ),
          ),
          Layer.provide(Layer.succeed(HttpServer.HttpServer, idleHttpServer)),
          Layer.provide(relayHttp),
          Layer.provideMerge(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
            ),
          ),
          Layer.provideMerge(authLayer),
        );

        yield* Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          const sessions = yield* SessionStore.SessionStore;
          const runtime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
          yield* sessions.issue({
            subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
            method: "dpop-access-token",
            proofKeyThumbprint: "installer-race-jkt",
            ttl: Duration.hours(1),
          });

          // Initial applyConfig sees missing binary, saves desiredConfigRef, and kicks off install.
          const initialStatus = yield* runtime.applyConfig({
            providerKind: "cloudflare_tunnel",
            connectorToken: "tok",
            tunnelId: "tun",
          });
          expect(initialStatus).toMatchObject({ status: "failed", failure: "not-installed" });
          yield* Deferred.await(installStarted);

          // Confirmed revocation clears desiredConfigRef while install is in flight.
          expect(yield* link.checkLinkStatus()).toEqual({ status: "revoked" });

          // Let the background install finish and await its post-install reconciliation milestone;
          // it must NOT spawn a connector.
          yield* Deferred.succeed(releaseInstall, undefined);
          yield* runtime.drainPendingInstall;
          expect(spawnCalls).toBe(0);
          expect(yield* runtime.inspectConnector).toBeNull();
        }).pipe(Effect.provide(linkLayer), Effect.scoped);
      }),
  );

  it.effect(
    "does not recreate an idle publish-only CLI link on startup if the relay revoked it while stopped",
    () => {
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [...linkedSecrets(), [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"]],
        onHttpRequest: (request) => {
          if (request.method === "GET") {
            return Effect.succeed(
              Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "trace-idle-startup-revoke",
                },
                { status: 401 },
              ),
            );
          }
          return Effect.die(`Unexpected ${request.method} ${request.url}`);
        },
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;

        // Idle: zero active cloud-connect sessions or grants, so periodic poll stays idle.
        expect(yield* auth.hasActiveCloudConnectAccess()).toBe(false);
        expect(yield* link.checkLinkStatus()).toEqual({ status: "idle" });
        expect(harness.requests).toHaveLength(0);

        // Automatic startup reconciliation probes the stored link first and refuses to recreate it.
        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
        expect(harness.requests).toHaveLength(1);
        expect(harness.requests[0]?.method).toBe("GET");
        expect(harness.requests[0]?.url).toBe(
          "https://relay.example.test/v1/environments/env_123/link",
        );
        expect(new TextDecoder().decode(harness.values.get(CLOUD_LINK_REVOKED))).toBe(
          CLOUD_LINK_REVOKED_CONFIRMED,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect.each([
    {
      label: "On-Prem sign-in",
      env: { RIPARIAN_AUTH_MODE: "riparian", RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080" },
    },
    { label: "a self-hosted relay", env: { T3CODE_SELF_HOSTED_RELAY: "1" } },
  ])("asks a self-hosted relay for no managed tunnel with $label", ({ env }) => {
    const payloads: Array<unknown> = [];
    const harness = makeRealAuthCloudHarness({
      env: { T3CODE_RELAY_URL: "http://10.0.0.5:8091", ...env },
      initialSecrets: [[CLOUD_CLI_DESIRED_LINK_SECRET, "managed"]],
      onHttpRequest: (request) =>
        Effect.gen(function* () {
          if (request.body._tag === "Uint8Array") {
            payloads.push(JSON.parse(new TextDecoder().decode(request.body.body)));
          }
          if (request.url.endsWith("/v1/client/environment-link-challenges")) {
            return Response.json({
              challenge: "challenge-1",
              expiresAt: "2099-01-01T00:00:00.000Z",
            });
          }
          if (request.url.endsWith("/v1/client/environment-links")) {
            return Response.json({
              ok: true,
              cloudUserId: "user-123",
              environmentId: "env_123",
              endpoint: {
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
                providerKind: "manual",
              },
              // The Go relay answers with no managed endpoint runtime.
              endpointRuntime: null,
              relayIssuer: "http://10.0.0.5:8091",
              environmentCredential: "env-cred-onprem",
              cloudMintPublicKey: cloudMintKeys.publicKey,
            });
          }
          return yield* Effect.die(`Unexpected ${request.method} ${request.url}`);
        }),
    });

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
        "managed",
      );
      expect(payloads).toHaveLength(2);
      for (const payload of payloads) {
        expect(payload).toMatchObject({ managedTunnelsEnabled: false });
      }
      expect(harness.applyConfigCalls.every((config) => config === null)).toBe(true);
      expect(
        new TextDecoder().decode(harness.values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)),
      ).toBe("env-cred-onprem");
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  const onPremEnv = {
    T3CODE_RELAY_URL: "http://10.0.0.5:8091",
    RIPARIAN_AUTH_MODE: "riparian",
    RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080",
    T3CODE_CONNECT_ENDPOINT_URL: "http://10.0.0.42:3773",
  };
  const cloudflareRuntime = {
    providerKind: "cloudflare_tunnel",
    connectorToken: "old-token",
    tunnelId: "old-tunnel",
  } as const;

  it.effect("refuses a managed tunnel On-Prem without touching the current link", () => {
    const harness = makeRealAuthCloudHarness({
      env: onPremEnv,
      initialSecrets: [...linkedSecrets(), [RELAY_URL_SECRET, onPremEnv.T3CODE_RELAY_URL]],
    });
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const proofError = yield* link
        .linkProof({
          challenge: "challenge-1",
          relayIssuer: onPremEnv.T3CODE_RELAY_URL,
          endpoint: {
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            providerKind: "cloudflare_tunnel",
          },
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        })
        .pipe(Effect.flip);
      expect(proofError).toMatchObject({ _tag: "CloudLinkOriginInvalidError", origin: "endpoint" });

      const before = new Map(harness.values);
      const configError = yield* link
        .applyRelayConfig({
          relayUrl: onPremEnv.T3CODE_RELAY_URL,
          cloudUserId: "user-123",
          environmentCredential: "env-cred-2",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: cloudflareRuntime,
        })
        .pipe(Effect.flip);
      expect(configError._tag).toBe("CloudLinkEndpointUnavailableError");
      expect(harness.values).toEqual(before);
      expect(harness.applyConfigCalls).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect.each([
    { name: "relay", cloudUserId: "user-123", relayUrl: "https://relay-b.example.test" },
    { name: "account", cloudUserId: "user-456", relayUrl: "https://relay.example.test" },
  ])("replaces a CLI-managed link with another $name only when asked, and for good", (next) => {
    const harness = makeRealAuthCloudHarness({
      initialSecrets: [
        ...linkedSecrets(),
        [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
        [PUBLISH_AGENT_ACTIVITY_SECRET, "true"],
        [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, "true"],
      ],
    });
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const sessions = yield* SessionStore.SessionStore;
      const session = yield* sessions.issue({
        subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
        method: "dpop-access-token",
        proofKeyThumbprint: "old-owner-jkt",
        ttl: Duration.hours(1),
      });
      const proof = {
        challenge: `e30.${Buffer.from(JSON.stringify({ sub: next.cloudUserId })).toString("base64url")}.sig`,
        relayIssuer: next.relayUrl,
        endpoint: {
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
          providerKind: "manual" as const,
        },
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      };
      const config = {
        relayUrl: next.relayUrl,
        cloudUserId: next.cloudUserId,
        environmentCredential: "env-cred-2",
        cloudMintPublicKey: cloudMintKeys.publicKey,
        endpointRuntime: null,
      };
      const before = new Map(harness.values);
      for (const refused of [
        Effect.asVoid(link.linkProof(proof)),
        Effect.asVoid(link.applyRelayConfig(config)),
      ]) {
        expect(yield* Effect.flip(refused)).toBeInstanceOf(CloudLink.CloudLinkAccountMismatchError);
      }
      // The relay can still refuse after the proof, so signing one must change nothing.
      yield* link.linkProof({ ...proof, replaceExisting: true });
      expect(harness.values).toEqual(before);
      yield* sessions.verify(session.token);

      yield* link.applyRelayConfig({ ...config, replaceExisting: true });
      expect(yield* link.linkState()).toMatchObject({
        linked: true,
        cloudUserId: next.cloudUserId,
        relayUrl: next.relayUrl,
        publishAgentActivity: false,
        holdWebhooksWhileOffline: false,
      });
      yield* sessions.verify(session.token).pipe(Effect.flip);
      // Startup must not restore the link the CLI had asked for.
      expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
      expect(harness.requests).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("keeps the previous link when its replacement cannot be saved", () => {
    const harness = makeRealAuthCloudHarness({
      initialSecrets: [
        ...linkedSecrets(),
        [RELAY_ISSUER_SECRET, "https://relay.example.test"],
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(cloudflareRuntime)],
        [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
        [PUBLISH_AGENT_ACTIVITY_SECRET, "true"],
        [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, "true"],
      ],
      connector: {
        pid: 456,
        readyConnections: 1,
        hostname: null,
        origin: null,
        protocol: null,
        connectedOrConfiguredAt: Effect.succeed(0),
      },
      // The write lands before it fails, so the rollback also has to undo the credential.
      onSecretSet: (name) =>
        name === RELAY_ENVIRONMENT_CREDENTIAL_SECRET && failWrite
          ? Effect.suspend(() => {
              failWrite = false;
              return new ServerSecretStore.SecretStorePersistError({
                resource: name,
                cause: new Error("disk full"),
              });
            })
          : Effect.void,
    });
    let failWrite = true;
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const before = new Map(harness.values);
      const error = yield* link
        .applyRelayConfig({
          relayUrl: "https://relay-b.example.test",
          cloudUserId: "user-456",
          environmentCredential: "env-cred-2",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
          replaceExisting: true,
          publishAgentActivity: false,
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "CloudLinkInternalError",
        operation: "persist-relay-config",
      });
      expect(harness.values).toEqual(before);
      // The old tunnel was running, so it comes back too.
      expect(harness.applyConfigCalls).toEqual([null, cloudflareRuntime]);
      expect(yield* link.linkState()).toMatchObject({
        linked: true,
        cloudUserId: "user-123",
        relayUrl: "https://relay.example.test/",
        relayIssuer: "https://relay.example.test",
        publishAgentActivity: true,
        holdWebhooksWhileOffline: true,
      });
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect.each([
    { mode: "managed", publishes: false },
    { mode: "publish_only", publishes: true },
  ])("moves a $mode CLI link to another relay without its old preferences", (input) => {
    const relayUrl = onPremEnv.T3CODE_RELAY_URL;
    const harness = makeRealAuthCloudHarness({
      env: onPremEnv,
      initialSecrets: [
        ...linkedSecrets(),
        [CLOUD_CLI_DESIRED_LINK_SECRET, input.mode],
        [PUBLISH_AGENT_ACTIVITY_SECRET, "true"],
        [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, "true"],
      ],
      onHttpRequest: (request) =>
        Effect.succeed(
          request.url.endsWith("/v1/client/environment-link-challenges")
            ? Response.json({ challenge: "challenge-1", expiresAt: "2099-01-01T00:00:00.000Z" })
            : request.url.endsWith("/v1/client/environment-links")
              ? Response.json({
                  ok: true,
                  cloudUserId: "user-123",
                  environmentId: "env_123",
                  endpoint: {
                    httpBaseUrl: "http://10.0.0.42:3773",
                    wsBaseUrl: "ws://10.0.0.42:3773",
                    providerKind: "manual",
                  },
                  endpointRuntime: null,
                  relayIssuer: relayUrl,
                  environmentCredential: "env-cred-onprem",
                  cloudMintPublicKey: cloudMintKeys.publicKey,
                })
              : Response.json({ ok: true }),
        ),
    });
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
        input.mode,
      );
      expect(yield* link.linkState()).toMatchObject({
        linked: true,
        cloudUserId: "user-123",
        relayUrl,
        // Only `t3 connect link --publish-only` asks to publish on the new relay.
        publishAgentActivity: input.publishes,
        holdWebhooksWhileOffline: false,
      });
      expect(new TextDecoder().decode(harness.values.get(CLOUD_CLI_DESIRED_LINK_SECRET))).toBe(
        input.mode,
      );
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect("never starts a leftover managed tunnel On-Prem, and still detects revocation", () => {
    const harness = makeRealAuthCloudHarness({
      env: onPremEnv,
      initialSecrets: [
        ...linkedSecrets(),
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(cloudflareRuntime)],
        [
          CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
          JSON.stringify({
            config: cloudflareRuntime,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
          }),
        ],
      ],
      onHttpRequest: () =>
        Effect.succeed(
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "not_authorized",
              traceId: "trace-1",
            },
            { status: 401 },
          ),
        ),
    });
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const origin = "http://127.0.0.1:3773";
      expect(yield* link.startManagedTunnelIfOriginConfirmed(origin)).toBe(false);
      expect(yield* link.registerManagedTunnelRecovery(origin)).toEqual({ status: "not_linked" });
      expect(yield* link.recoverManagedTunnel(origin)).toBe(false);
      expect(yield* link.releaseManagedTunnelOnShutdown()).toBe(false);
      expect(harness.applyConfigCalls).toEqual([]);
      expect(harness.requests).toEqual([]);

      const state = yield* link.linkState();
      expect(state).toMatchObject({ linked: true, managedTunnelActive: false });
      expect(state).not.toHaveProperty("reachability");

      expect(yield* link.checkLinkStatus({ ignoreIdleGate: true })).toMatchObject({
        status: "revoked",
      });
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect.each([
    { name: "this server's, from an older request", saved: {}, env: onPremEnv, host: "10.0.0.42" },
    {
      name: "the request's, over this server's stale one",
      saved: { directEndpointUrl: "http://10.0.0.43:3773" },
      env: onPremEnv,
      host: "10.0.0.43",
    },
    {
      name: "the request's, when this server started without On-Prem settings",
      saved: { directEndpointUrl: "http://10.0.0.43:3773" },
      env: {},
      host: "10.0.0.43",
    },
    {
      name: "loopback, when an On-Prem request named none and this server has no On-Prem settings",
      saved: { managedTunnelsEnabled: false },
      env: {},
      host: "127.0.0.1",
    },
    {
      name: "loopback, when an On-Prem request named none and this server's own is stale",
      saved: { managedTunnelsEnabled: false },
      env: onPremEnv,
      host: "127.0.0.1",
    },
    {
      name: "loopback, when an On-Prem request named none and this server's own is malformed",
      saved: { managedTunnelsEnabled: false },
      env: { ...onPremEnv, T3CODE_CONNECT_ENDPOINT_URL: "/wrong" },
      host: "127.0.0.1",
    },
  ])("links an approved host request at a direct endpoint: $name", ({ saved, env, host }) => {
    let endpoint: unknown;
    const harness = makeRealAuthCloudHarness({
      env,
      initialSecrets: [
        [
          CLOUD_HOST_REQUEST_SECRET,
          JSON.stringify({
            requestId: "hr_1",
            relayUrl: onPremEnv.T3CODE_RELAY_URL,
            hostKeyThumbprint: "thumbprint",
            maskedAddress: "o***@acme.test",
            status: "approved",
            expiresAt: "2099-01-01T00:00:00.000Z",
            lastError: null,
            ...saved,
          }),
        ],
      ],
      onHttpRequest: (request) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("missing proof");
          const { proof } = JSON.parse(new TextDecoder().decode(request.body.body)) as {
            proof: string;
          };
          endpoint = (yield* decodeRelayJwt(proof).pipe(Effect.orDie)).endpoint;
          return Response.json({
            ok: true,
            cloudUserId: "user-123",
            environmentId: "env_123",
            endpoint,
            endpointRuntime: null,
            relayIssuer: onPremEnv.T3CODE_RELAY_URL,
            environmentCredential: "env-cred-onprem",
            cloudMintPublicKey: cloudMintKeys.publicKey,
          });
        }),
    });
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.linkFromHostRequest("http://127.0.0.1:3773", {
          relayUrl: onPremEnv.T3CODE_RELAY_URL,
          requestId: "hr_1",
          challenge: "challenge-1",
        }),
      ).toBe(true);
      expect(endpoint).toMatchObject({
        httpBaseUrl: expect.stringContaining(`http://${host}:3773`),
        providerKind: "manual",
      });
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  });

  it.effect(
    "defers startup reconciliation with a retryable error when the status probe is unavailable, while keeping 404 fallback",
    () => {
      let probeStatus = 503;
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [...linkedSecrets(), [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"]],
        onHttpRequest: (request) => {
          if (request.method === "GET") {
            return Effect.succeed(new Response("status", { status: probeStatus }));
          }
          if (request.url.endsWith("/v1/client/environment-link-challenges")) {
            return Effect.succeed(
              Response.json({ challenge: "challenge-1", expiresAt: "2099-01-01T00:00:00.000Z" }),
            );
          }
          if (request.url.endsWith("/v1/client/environment-links")) {
            return Effect.succeed(
              Response.json({
                ok: true,
                cloudUserId: "user-123",
                environmentId: "env_123",
                endpoint: {
                  httpBaseUrl: "http://127.0.0.1:3773",
                  wsBaseUrl: "ws://127.0.0.1:3773",
                  providerKind: "manual",
                },
                endpointRuntime: null,
                relayIssuer: "https://relay.example.test",
                environmentCredential: "env-cred-older-relay",
                cloudMintPublicKey: cloudMintKeys.publicKey,
              }),
            );
          }
          return Effect.die(`Unexpected ${request.method} ${request.url}`);
        },
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const failure = yield* link
          .reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")
          .pipe(Effect.flip);
        expect(CloudLink.shouldRetryCloudLink(failure)).toBe(true);
        expect(harness.requests.map((request) => request.method)).toEqual(["GET"]);

        // Older relays returning 404 still fall back to reconciling.
        probeStatus = 404;
        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
          "publish_only",
        );
        expect(
          new TextDecoder().decode(harness.values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)),
        ).toBe("env-cred-older-relay");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect(
    "replaces a link revoked while stopped on first startup after explicit CLI relink and revokes old access",
    () => {
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [
          ...linkedSecrets(),
          [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
          [CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET, "true"],
        ],
        onHttpRequest: (request) => {
          if (request.method === "GET") {
            return Effect.succeed(
              Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "trace-cli-relink",
                },
                { status: 401 },
              ),
            );
          }
          if (request.url.endsWith("/v1/client/environment-link-challenges")) {
            return Effect.succeed(
              Response.json({
                challenge: "challenge-relink",
                expiresAt: "2099-01-01T00:00:00.000Z",
              }),
            );
          }
          if (request.url.endsWith("/v1/client/environment-links")) {
            return Effect.succeed(
              Response.json({
                ok: true,
                cloudUserId: "user-456",
                environmentId: "env_123",
                endpoint: {
                  httpBaseUrl: "http://127.0.0.1:3773",
                  wsBaseUrl: "ws://127.0.0.1:3773",
                  providerKind: "manual",
                },
                endpointRuntime: null,
                relayIssuer: "https://relay.example.test",
                environmentCredential: "env-cred-relinked",
                cloudMintPublicKey: cloudMintKeys.publicKey,
              }),
            );
          }
          return Effect.die(`Unexpected ${request.method} ${request.url}`);
        },
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const sessions = yield* SessionStore.SessionStore;
        const oldSession = yield* sessions.issue({
          subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
          method: "dpop-access-token",
          proofKeyThumbprint: "old-cli-relink-jkt",
          ttl: Duration.hours(1),
        });

        expect(
          managedTunnelStartupAction({
            wantsCliLink: true,
            replaceRevokedLink: true,
            registration: { status: "revoked" },
          }),
        ).toEqual({ action: "reconcile_link" });
        expect(
          managedTunnelStartupAction({
            wantsCliLink: true,
            replaceRevokedLink: false,
            registration: { status: "revoked" },
          }),
        ).toEqual({ action: "none" });

        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
          "publish_only",
        );
        // Old cloud-connect session was revoked before replacing the link.
        const verifyFailure = yield* sessions.verify(oldSession.token).pipe(Effect.flip);
        expect(verifyFailure).toBeDefined();
        // Fresh link is active, desired flag preserved, and one-shot replacement marker cleared.
        expect(yield* link.linkState()).toMatchObject({
          linked: true,
          linkRevoked: false,
          cloudUserId: "user-456",
        });
        expect(
          new TextDecoder().decode(harness.values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)),
        ).toBe("env-cred-relinked");
        expect(harness.values.has(CLOUD_CLI_DESIRED_LINK_SECRET)).toBe(true);
        expect(harness.values.has(CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET)).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect.each([false, true] as const)(
    "clears the one-shot replacement marker when the stored link is active and blocks cross-account switching before link POST (unconfirmedRevoked=%s)",
    (unconfirmedRevoked) => {
      const challengeForOtherAccount = `e30.${Buffer.from(
        JSON.stringify({ sub: "user-456" }),
        "utf8",
      ).toString("base64url")}.sig`;
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [
          ...linkedSecrets(),
          ...(unconfirmedRevoked ? ([[CLOUD_LINK_REVOKED, "true"]] as const) : []),
          [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
          [CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET, "true"],
        ],
        onHttpRequest: (request) => {
          if (request.method === "GET") {
            return Effect.succeed(Response.json({ ok: true }));
          }
          if (request.url.endsWith("/v1/client/environment-link-challenges")) {
            return Effect.succeed(
              Response.json({
                challenge: challengeForOtherAccount,
                expiresAt: "2099-01-01T00:00:00.000Z",
              }),
            );
          }
          return Effect.die(`Must not send ${request.method} ${request.url} on account mismatch`);
        },
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        const failure = yield* link
          .reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")
          .pipe(Effect.flip);
        expect(failure).toBeInstanceOf(CloudLink.CloudLinkAccountMismatchError);
        expect(harness.values.has(CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET)).toBe(false);
        expect(
          harness.requests.filter((request) =>
            request.url.endsWith("/v1/client/environment-links"),
          ),
        ).toHaveLength(0);
        expect(yield* link.linkState()).toMatchObject({
          linked: true,
          linkRevoked: unconfirmedRevoked,
          cloudUserId: "user-123",
        });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect(
    "skips re-posting an already-linked publish-only host only when mint key is present and advertised endpoint matches",
    () => {
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [
          ...linkedSecrets(),
          [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
          [CLOUD_CLI_RECONCILED_ENDPOINT_SECRET, "http://127.0.0.1:3773"],
        ],
        onHttpRequest: (request) => {
          if (request.method === "GET") {
            return Effect.succeed(Response.json({ ok: true }));
          }
          if (request.url.endsWith("/v1/client/environment-link-challenges")) {
            return Effect.succeed(
              Response.json({
                challenge: "challenge-repair",
                expiresAt: "2099-01-01T00:00:00.000Z",
              }),
            );
          }
          if (request.url.endsWith("/v1/client/environment-links")) {
            return Effect.succeed(
              Response.json({
                ok: true,
                cloudUserId: "user-123",
                environmentId: "env_123",
                endpoint: {
                  httpBaseUrl: "http://127.0.0.1:3773",
                  wsBaseUrl: "ws://127.0.0.1:3773",
                  providerKind: "manual",
                },
                endpointRuntime: null,
                relayIssuer: "https://relay.example.test",
                environmentCredential: "env-cred-repaired",
                cloudMintPublicKey: cloudMintKeys.publicKey,
              }),
            );
          }
          return Effect.die(`Unexpected ${request.method} ${request.url}`);
        },
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        // Complete link with matching endpoint skips POST.
        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
          "publish_only",
        );
        expect(harness.requests.map((request) => request.method)).toEqual(["GET"]);

        // Removing a previously advertised manual endpoint forces reconciliation to update the relay.
        harness.values.set(
          CLOUD_CLI_RECONCILED_ENDPOINT_SECRET,
          new TextEncoder().encode("https://old-manual.example.test"),
        );
        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
          "publish_only",
        );
        expect(
          new TextDecoder().decode(harness.values.get(CLOUD_CLI_RECONCILED_ENDPOINT_SECRET)),
        ).toBe("http://127.0.0.1:3773");

        // Missing mint public key (interrupted link install) also forces repair reconciliation.
        const requestsBeforeMissingKey = harness.requests.length;
        harness.values.delete(CLOUD_MINT_PUBLIC_KEY);
        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
          "publish_only",
        );
        expect(harness.requests.slice(requestsBeforeMissingKey).map((r) => r.method)).toEqual([
          "GET",
          "POST",
          "POST",
        ]);
        expect(harness.values.has(CLOUD_MINT_PUBLIC_KEY)).toBe(true);

        // Changing T3CODE_RELAY_URL away from the stored relay origin also forces reconciliation.
        const requestsBeforeRelayChange = harness.requests.length;
        harness.values.set(
          RELAY_URL_SECRET,
          new TextEncoder().encode("https://old-relay.example.test"),
        );
        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBe(
          "publish_only",
        );
        expect(harness.requests.slice(requestsBeforeRelayChange).map((r) => r.method)).toEqual([
          "GET",
          "POST",
          "POST",
        ]);
        expect(new TextDecoder().decode(harness.values.get(RELAY_URL_SECRET))).toBe(
          "https://relay.example.test",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect(
    "does not replace or POST over an unconfirmed revocation mark when an older relay lacks the status probe",
    () => {
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [
          ...linkedSecrets(),
          [CLOUD_LINK_REVOKED, "true"],
          [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
          [CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET, "true"],
        ],
        onHttpRequest: (request) => {
          if (request.method === "GET") {
            return Effect.succeed(new Response("not found", { status: 404 }));
          }
          return Effect.die(`Unexpected state-changing ${request.method} ${request.url}`);
        },
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
        expect(harness.requests.map((request) => request.method)).toEqual(["GET"]);
        expect(yield* link.linkState()).toMatchObject({
          linked: true,
          linkRevoked: true,
          cloudUserId: "user-123",
        });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect(
    "confirms revocation of an idle legacy managed config without tunnelId so explicit relink runs on first startup",
    () => {
      const harness = makeRealAuthCloudHarness({
        initialSecrets: [
          ...linkedSecrets(),
          [
            CLOUD_ENDPOINT_RUNTIME_CONFIG,
            JSON.stringify({ providerKind: "cloudflare_tunnel", connectorToken: "legacy-token" }),
          ],
          [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
          [CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET, "true"],
        ],
        onHttpRequest: (request) => {
          if (request.method === "GET") {
            return Effect.succeed(
              Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "trace-legacy-revoke",
                },
                { status: 401 },
              ),
            );
          }
          return Effect.die(`Unexpected ${request.method} ${request.url}`);
        },
      });

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        // Startup runs ignoreIdleGate: true when replaceRevokedLink is set.
        expect(yield* link.checkLinkStatus({ ignoreIdleGate: true })).toEqual({
          status: "revoked",
        });
        const registration = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773");
        expect(registration).toEqual({ status: "revoked" });
        expect(
          managedTunnelStartupAction({
            wantsCliLink: true,
            replaceRevokedLink: true,
            registration,
          }),
        ).toEqual({ action: "reconcile_link" });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    },
  );

  it.effect.each(["different-credential", "same-credential-after-unlink"] as const)(
    "prevents a stale in-flight probe from revoking a relinked environment (%s)",
    (relinkMode) =>
      Effect.gen(function* () {
        const probeInFlight = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const harness = makeRealAuthCloudHarness({
          initialSecrets: linkedSecrets(),
          onHttpRequest: () =>
            Deferred.succeed(probeInFlight, undefined).pipe(
              Effect.andThen(Deferred.await(releaseProbe)),
              Effect.as(
                Response.json(
                  {
                    _tag: "RelayAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_bearer",
                    traceId: "trace-stale-probe",
                  },
                  { status: 401 },
                ),
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          const sessions = yield* SessionStore.SessionStore;
          yield* sessions.issue({
            subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
            method: "dpop-access-token",
            proofKeyThumbprint: "old-jkt",
            ttl: Duration.hours(1),
          });

          const probeFiber = yield* Effect.forkScoped(link.checkLinkStatus());
          yield* Deferred.await(probeInFlight);

          if (relinkMode === "same-credential-after-unlink") {
            yield* link.unlink();
          }
          yield* link.applyRelayConfig({
            relayUrl: "https://relay.example.test",
            cloudUserId: "user-123",
            environmentCredential:
              relinkMode === "different-credential" ? "env-cred-fresh" : "env-cred-1",
            cloudMintPublicKey: cloudMintKeys.publicKey,
            endpointRuntime: null,
          });
          const newSession = yield* sessions.issue({
            subject: EnvironmentAuth.CLOUD_CONNECT_SUBJECT,
            method: "dpop-access-token",
            proofKeyThumbprint: "fresh-jkt",
            ttl: Duration.hours(1),
          });

          yield* Deferred.succeed(releaseProbe, undefined);
          expect(yield* Fiber.join(probeFiber)).toEqual({ status: "superseded" });
          expect(harness.values.has(CLOUD_LINK_REVOKED)).toBe(false);
          expect((yield* sessions.verify(newSession.token)).sessionId).toBe(newSession.sessionId);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect(
    "readRelayConnection rejects torn reads, ABA relay switches, and confirmed revocations",
    () =>
      Effect.gen(function* () {
        const encode = (value: string) => new TextEncoder().encode(value);
        const values = new Map<string, Uint8Array>([
          [RELAY_URL_SECRET, encode("https://old-relay.example.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-old")],
        ]);
        let onGet: ((name: string) => void) | undefined;
        const store: ServerSecretStore.ServerSecretStore["Service"] = {
          get: (name) =>
            Effect.sync(() => {
              const value = Option.fromNullishOr(values.get(name));
              onGet?.(name);
              return value;
            }),
          set: (name, value) => Effect.sync(() => void values.set(name, value)),
          create: (name, value) => Effect.sync(() => void values.set(name, value)),
          getOrCreateRandom: () => unusedSecretStoreOperation(),
          remove: (name) => Effect.sync(() => void values.delete(name)),
        };

        // Origin switch overlapping after URL is read must not pair old URL with new credential.
        let switched = false;
        onGet = (name) => {
          if (name === RELAY_URL_SECRET && !switched) {
            switched = true;
            values.delete(RELAY_URL_SECRET);
            values.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-new"));
            values.set(RELAY_URL_SECRET, encode("https://new-relay.example.test"));
          }
        };
        expect(
          yield* readRelayConnection.pipe(
            Effect.provideService(ServerSecretStore.ServerSecretStore, store),
          ),
        ).toBeNull();

        // ABA switch (old -> other -> old with fresh credential) overlapping between credential
        // read and re-verification must not pair old URL with other relay's credential.
        values.set(RELAY_URL_SECRET, encode("https://old-relay.example.test"));
        values.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-old"));
        let abaStage = 0;
        onGet = (name) => {
          if (name === RELAY_URL_SECRET && abaStage === 0) {
            abaStage = 1;
            values.delete(RELAY_URL_SECRET);
            values.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-other"));
            values.set(RELAY_URL_SECRET, encode("https://other-relay.example.test"));
          } else if (name === RELAY_ENVIRONMENT_CREDENTIAL_SECRET && abaStage === 1) {
            abaStage = 2;
            values.delete(RELAY_URL_SECRET);
            values.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-old-2"));
            values.set(RELAY_URL_SECRET, encode("https://old-relay.example.test"));
          }
        };
        expect(
          yield* readRelayConnection.pipe(
            Effect.provideService(ServerSecretStore.ServerSecretStore, store),
          ),
        ).toBeNull();

        // Confirmed revocation fails closed; settled link returns matching URL and credential.
        onGet = undefined;
        values.set(RELAY_URL_SECRET, encode("https://new-relay.example.test"));
        values.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-new"));
        values.set(CLOUD_LINK_REVOKED, encode(CLOUD_LINK_REVOKED_CONFIRMED));
        expect(
          yield* readRelayConnection.pipe(
            Effect.provideService(ServerSecretStore.ServerSecretStore, store),
          ),
        ).toBeNull();

        values.delete(CLOUD_LINK_REVOKED);
        expect(
          yield* readRelayConnection.pipe(
            Effect.provideService(ServerSecretStore.ServerSecretStore, store),
          ),
        ).toEqual({
          url: "https://new-relay.example.test",
          environmentCredential: "cred-new",
        });
      }),
  );

  it.effect(
    "serializes webhook preference updates and held-webhook wakes with in-flight relay switches",
    () =>
      Effect.gen(function* () {
        const credentialWritten = yield* Deferred.make<void>();
        const releaseSwitch = yield* Deferred.make<void>();
        const fetchRequests: Array<{
          readonly url: string;
          readonly authorization: string | null;
        }> = [];
        const mockFetch: typeof globalThis.fetch = Object.assign(
          (
            input: Parameters<typeof globalThis.fetch>[0],
            init?: Parameters<typeof globalThis.fetch>[1],
          ) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            fetchRequests.push({
              url,
              authorization: new Headers(init?.headers).get("authorization"),
            });
            return Promise.resolve(
              Response.json(
                url.endsWith("/hooks/wake")
                  ? { ok: true, pending: false }
                  : { ok: true, holdWebhooksWhileOffline: true },
              ),
            );
          },
          { preconnect: () => {} },
        );

        const harness = makeRealAuthCloudHarness({
          initialSecrets: [...linkedSecrets(), [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, "true"]],
          onHttpRequest: (request) =>
            Effect.promise(() => mockFetch(request.url, { headers: request.headers })),
          onSecretSet: (name) =>
            name === RELAY_ENVIRONMENT_CREDENTIAL_SECRET
              ? Deferred.succeed(credentialWritten, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseSwitch)),
                )
              : Effect.void,
        });

        yield* Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          const switchFiber = yield* Effect.forkScoped(
            link.applyRelayConfig({
              relayUrl: "https://new-relay.example.test",
              cloudUserId: "user-123",
              environmentCredential: "env-cred-new",
              cloudMintPublicKey: cloudMintKeys.publicKey,
              endpointRuntime: null,
              replaceExisting: true,
            }),
          );
          yield* Deferred.await(credentialWritten);

          // Overlapping preference push waits on withLinkStateLock instead of pairing old URL + new cred.
          const prefFiber = yield* Effect.forkScoped(
            link.updatePreferences({
              publishAgentActivity: true,
              holdWebhooksWhileOffline: true,
            }),
          );
          yield* Effect.yieldNow;
          expect(fetchRequests).toEqual([]);

          yield* Deferred.succeed(releaseSwitch, undefined);
          yield* Fiber.join(switchFiber);
          yield* Fiber.join(prefFiber);

          expect(fetchRequests).toEqual([
            {
              url: "https://new-relay.example.test/v1/environments/env_123/link-preferences",
              authorization: "Bearer env-cred-new",
            },
          ]);
        }).pipe(
          Effect.provide(harness.layer),
          Effect.provideService(FetchHttpClient.Fetch, mockFetch),
          Effect.scoped,
        );

        // HeldHooksWaker also waits on withLinkStateLock when a reconnect fires mid-switch.
        fetchRequests.length = 0;
        const encode = (value: string) => new TextEncoder().encode(value);
        const wakerSecrets = new Map<string, Uint8Array>([
          [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("true")],
          [RELAY_URL_SECRET, encode("https://old-relay.example.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-old")],
        ]);
        const wakerLock = yield* Semaphore.make(1);
        const wakerLockHeld = yield* Deferred.make<void>();
        const releaseWakerSwitch = yield* Deferred.make<void>();
        const wakerStore: ServerSecretStore.ServerSecretStore["Service"] = {
          get: (name) => Effect.sync(() => Option.fromNullishOr(wakerSecrets.get(name))),
          set: (name, value) => Effect.sync(() => void wakerSecrets.set(name, value)),
          create: (name, value) => Effect.sync(() => void wakerSecrets.set(name, value)),
          getOrCreateRandom: () => unusedSecretStoreOperation(),
          remove: (name) => Effect.sync(() => void wakerSecrets.delete(name)),
        };

        const wakerSwitchFiber = yield* Effect.forkScoped(
          wakerLock.withPermits(1)(
            Effect.gen(function* () {
              wakerSecrets.delete(RELAY_URL_SECRET);
              wakerSecrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-new"));
              yield* Deferred.succeed(wakerLockHeld, undefined);
              yield* Deferred.await(releaseWakerSwitch);
              wakerSecrets.set(RELAY_URL_SECRET, encode("https://new-relay.example.test"));
            }),
          ),
        );
        yield* Deferred.await(wakerLockHeld);

        yield* Layer.build(HeldHooksWaker.layer).pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, wakerStore),
          Effect.provideService(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
              getDescriptor: unusedSecretStoreOperation(),
            }),
          ),
          Effect.provideService(
            ManagedEndpointRuntime.CloudManagedEndpointRuntime,
            ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
              applyConfig: () => unusedSecretStoreOperation(),
              recoveryRequests: Stream.empty,
              requestRecovery: () => Effect.void,
              restartConnector: () => Effect.succeed(false),
              drainPendingInstall: Effect.void,
              tunnelConnected: Stream.make(undefined),
              tunnelWanted: Stream.empty,
              inspectConnector: Effect.succeed(null),
              readinessChanged: Stream.empty,
              withLinkStateLock: wakerLock.withPermits(1),
            }),
          ),
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, mockFetch),
        );

        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        expect(fetchRequests).toEqual([]);

        yield* Deferred.succeed(releaseWakerSwitch, undefined);
        yield* Fiber.join(wakerSwitchFiber);
        yield* TestClock.adjust("1 second");
        expect(fetchRequests).toEqual([
          {
            url: "https://new-relay.example.test/v1/environments/env_123/hooks/wake",
            authorization: "Bearer cred-new",
          },
        ]);
      }).pipe(Effect.scoped),
  );
});
