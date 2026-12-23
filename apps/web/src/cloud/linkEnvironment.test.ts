import {
  type AdvertisedEndpoint,
  type DesktopBridge,
  EnvironmentId,
  type RelayClientInstallProgressEvent,
  WS_METHODS,
} from "@t3tools/contracts";
import { RelayAuthInvalidError, RelayWebClientId } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-react";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  EnvironmentSupervisor,
  connectionStatusText,
  mapManagedRelayError,
  presentConnectionState,
} from "@t3tools/client-runtime/connection";
import { type RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { __resetDesktopPrimaryAuthForTests } from "../environments/primary/desktopAuth";

import { presentSavedCloudEnvironmentConnection } from "../components/cloud/cloudEnvironmentConnectionPresentation";
import { onPremRelayErrorMessage } from "../riparian/onPremConnect";
import { linkEnvironmentToCloud, readCloudLinkState } from "./linkEnvironment";
import { relayFailureReason } from "./relayFailureReason";

const TARGET = {
  environmentId: "environment-1",
  label: "Desktop",
  httpBaseUrl: "http://127.0.0.1:3000",
  wsBaseUrl: "ws://127.0.0.1:3000",
};

const SAVED_SERVICE_TARGET = {
  environmentId: "saved-service",
  label: "Service",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
};

const relayClientInstallDialog = vi.hoisted(() => ({
  requestConfirmation: vi.fn(),
  reportProgress: vi.fn(),
  finish: vi.fn(),
}));

vi.mock("./relayClientInstallDialog", () => ({
  requestRelayClientInstallConfirmation: relayClientInstallDialog.requestConfirmation,
  reportRelayClientInstallProgress: relayClientInstallDialog.reportProgress,
  finishRelayClientInstall: relayClientInstallDialog.finish,
}));

const createProof = vi.fn(() => Effect.succeed("dpop-proof"));
const layerDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("thumbprint"),
    createProof,
  }),
);

function layerRelay() {
  const layerHttp = layerRemoteHttpClient(globalThis.fetch);
  return Layer.mergeAll(
    layerHttp,
    ManagedRelay.layer({
      relayUrl: "https://relay.example.test",
      clientId: RelayWebClientId,
    }).pipe(Layer.provideMerge(layerDpopSigner), Layer.provide(layerHttp)),
  );
}

function layerRegistry(options?: {
  readonly status?: { readonly status: "available" | "missing"; readonly version: string };
  readonly installEvents?: ReadonlyArray<RelayClientInstallProgressEvent>;
}) {
  return Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const client = {
        [WS_METHODS.cloudGetRelayClientStatus]: () =>
          Effect.succeed(options?.status ?? { status: "available", version: "2026.6.0" }),
        [WS_METHODS.cloudInstallRelayClient]: () =>
          Stream.fromIterable(options?.installEvents ?? []),
      } as unknown as RpcSession["client"];
      const session: RpcSession = {
        client,
        initialConfig: Effect.never,
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const makeSupervisor = Effect.fn(function* (prepared: Option.Option<PreparedConnection>) {
        return EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make(TARGET.environmentId),
            label: TARGET.label,
            httpBaseUrl: TARGET.httpBaseUrl,
            wsBaseUrl: TARGET.wsBaseUrl,
          }),
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make(prepared),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      });
      const supervisors = new Map([
        [
          TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(TARGET.environmentId),
              label: TARGET.label,
              httpBaseUrl: TARGET.httpBaseUrl,
              socketUrl: `${TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "desktop-bearer-token" },
              target: new PrimaryConnectionTarget({
                environmentId: EnvironmentId.make(TARGET.environmentId),
                label: TARGET.label,
                httpBaseUrl: TARGET.httpBaseUrl,
                wsBaseUrl: TARGET.wsBaseUrl,
              }),
            }),
          ),
        ],
        [
          SAVED_SERVICE_TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
              label: SAVED_SERVICE_TARGET.label,
              httpBaseUrl: SAVED_SERVICE_TARGET.httpBaseUrl,
              socketUrl: `${SAVED_SERVICE_TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "saved-service-token" },
              target: new BearerConnectionTarget({
                environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
                label: SAVED_SERVICE_TARGET.label,
                connectionId: "saved-service-connection",
              }),
            }),
          ),
        ],
      ]);
      const supervisorFor = (environmentId: EnvironmentId) => supervisors.get(environmentId)!;
      const registry = {
        run: <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
        runStream: <A, E, R>(environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      return EnvironmentRegistry.EnvironmentRegistry.of(registry);
    }),
  );
}

function layerServices(options?: Parameters<typeof layerRegistry>[0]) {
  return Layer.mergeAll(layerRelay(), layerRegistry(options));
}

function withServices<A, E>(
  effect: Effect.Effect<
    A,
    E,
    | HttpClient.HttpClient
    | ManagedRelay.ManagedRelayClient
    | EnvironmentRegistry.EnvironmentRegistry
  >,
  options?: Parameters<typeof layerRegistry>[0],
) {
  return effect.pipe(Effect.provide(layerServices(options)));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
  relayClientInstallDialog.requestConfirmation.mockResolvedValue(true);
});

afterEach(() => {
  __resetDesktopPrimaryAuthForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("web cloud link environment client", () => {
  it.effect("reads link state from the chosen environment with its own credentials", () =>
    Effect.gen(function* () {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({
          linked: true,
          cloudUserId: "user-1",
          relayUrl: "https://relay.example.test",
          relayIssuer: "https://relay.example.test",
          managedTunnelActive: true,
          publishAgentActivity: false,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("window", {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBearerToken: vi.fn().mockResolvedValue("desktop-bearer-token"),
        } as unknown as DesktopBridge,
      });

      for (const [target, token] of [
        [TARGET, "desktop-bearer-token"],
        [SAVED_SERVICE_TARGET, "saved-service-token"],
      ] as const) {
        fetchMock.mockClear();
        yield* withServices(
          readCloudLinkState({
            target: { environmentId: EnvironmentId.make(target.environmentId) },
          }),
        );

        const [input, init] = fetchMock.mock.calls[0]!;
        const request = new Request(input, init);
        expect(new URL(request.url).origin).toBe(target.httpBaseUrl);
        expect(request.credentials).not.toBe("include");
        expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
      }
    }),
  );

  const RELAY_URL = "https://relay.example.test";
  const LOOPBACK = { httpBaseUrl: "http://127.0.0.1:3000", wsBaseUrl: "ws://127.0.0.1:3000" };
  const LAN = { httpBaseUrl: "http://192.168.1.20:3000", wsBaseUrl: "ws://192.168.1.20:3000" };
  const advertised = (
    httpBaseUrl: string,
    status: AdvertisedEndpoint["status"],
    reachability: AdvertisedEndpoint["reachability"],
  ) => ({ httpBaseUrl, status, reachability }) as AdvertisedEndpoint;
  const loopbackEndpoint = advertised("http://127.0.0.1:3000/", "available", "loopback");
  const customEndpoint = advertised("https://custom.example.test/", "unknown", "public");

  /** Answers the whole link flow; the relay echoes the provider kind the client asked for. */
  function stubLinkFlow(
    onPrem: boolean,
    endpoints: ReadonlyArray<AdvertisedEndpoint>,
    challengeStatus = 200,
  ) {
    const bodies = new Map<string, any>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        const body = await request.json();
        bodies.set(pathname, body);
        switch (pathname) {
          case "/v1/client/environment-link-challenges":
            return Response.json(
              { challenge: "challenge", expiresAt: "2026-12-22T00:00:00.000Z" },
              { status: challengeStatus },
            );
          case "/api/connect/link-proof":
            return Response.json("signed-proof");
          case "/v1/client/environment-links":
            return Response.json({
              ok: true,
              cloudUserId: "user-1",
              environmentId: TARGET.environmentId,
              endpoint: {
                ...LOOPBACK,
                providerKind: body.managedTunnelsEnabled ? "cloudflare_tunnel" : "manual",
              },
              endpointRuntime: null,
              relayIssuer: RELAY_URL,
              environmentCredential: "credential",
              cloudMintPublicKey: "public-key",
            });
          default:
            return Response.json({ ok: true, endpointRuntimeStatus: { status: "disabled" } });
        }
      }),
    );
    const setServerExposureMode = vi.fn();
    vi.stubGlobal("window", {
      location: { origin: "t3code://app" },
      ...(onPrem
        ? { __RIPARIAN_CONFIG__: { authMode: "riparian", relayUrl: RELAY_URL } }
        : undefined),
      desktopBridge: {
        getAdvertisedEndpoints: async () => endpoints,
        setServerExposureMode,
      } as unknown as DesktopBridge,
    });
    return { bodies, setServerExposureMode };
  }

  it.effect.each([
    {
      name: "On-Prem registers the reachable address, never an unchecked custom one",
      onPrem: true,
      endpoints: [
        loopbackEndpoint,
        customEndpoint,
        advertised("http://192.168.1.20:3000/", "available", "lan"),
      ],
      expected: { ...LAN, providerKind: "manual" },
    },
    {
      name: "On-Prem keeps the loopback address while network access is off",
      onPrem: true,
      endpoints: [loopbackEndpoint, customEndpoint],
      expected: { ...LOOPBACK, providerKind: "manual" },
    },
    {
      name: "Cloud keeps requesting a managed tunnel",
      onPrem: false,
      endpoints: [advertised("http://192.168.1.20:3000/", "available", "lan")],
      expected: { ...LOOPBACK, providerKind: "cloudflare_tunnel" },
    },
  ])("$name", ({ onPrem, endpoints, expected }) =>
    Effect.gen(function* () {
      const { bodies, setServerExposureMode } = stubLinkFlow(onPrem, endpoints);
      relayClientInstallDialog.requestConfirmation.mockResolvedValue(false);

      // The missing connector would fail the link if On-Prem still asked for one.
      const result = yield* withServices(
        linkEnvironmentToCloud({
          target: { environmentId: EnvironmentId.make(TARGET.environmentId) },
          clerkToken: "token",
        }),
        onPrem ? { status: { status: "missing", version: "2026.6.0" } } : undefined,
      ).pipe(Effect.result);

      expect(result._tag).toBe("Success");
      expect(bodies.get("/api/connect/link-proof").endpoint).toEqual(expected);
      for (const path of ["environment-link-challenges", "environment-links"]) {
        expect(bodies.get(`/v1/client/${path}`).managedTunnelsEnabled).toBe(!onPrem);
      }
      expect(setServerExposureMode).not.toHaveBeenCalled();
    }),
  );

  it.effect("asks the environment to replace a link only once the new relay answers", () =>
    Effect.gen(function* () {
      const replace = () =>
        withServices(
          linkEnvironmentToCloud({
            target: { environmentId: EnvironmentId.make(TARGET.environmentId) },
            clerkToken: "token",
            replaceExisting: true,
            publishAgentActivity: false,
          }),
        );
      const refused = stubLinkFlow(true, [], 503);
      yield* Effect.flip(replace());
      expect([...refused.bodies.keys()]).toEqual(["/v1/client/environment-link-challenges"]);

      const { bodies } = stubLinkFlow(true, []);
      yield* replace();
      expect(bodies.get("/api/connect/link-proof")).toMatchObject({ replaceExisting: true });
      expect(bodies.get("/api/connect/relay-config")).toMatchObject({
        replaceExisting: true,
        publishAgentActivity: false,
      });
    }),
  );

  it("points a relay that does not answer at the On-Prem relay settings", () => {
    const failed = (fields: { transportFailed?: boolean; status?: number }) =>
      new ManagedRelay.ManagedRelayRequestFailedError({
        action: "create relay environment link challenge",
        cause: null,
        ...fields,
      });
    const timedOut = new ManagedRelay.ManagedRelayRequestTimeoutError({
      activity: "Relay environment link challenge",
      timeoutMs: 1,
      traceId: null,
    });
    const reasons = (authBaseUrl: string) => {
      vi.stubGlobal("window", {
        __RIPARIAN_CONFIG__: { authMode: "riparian", authBaseUrl, relayUrl: RELAY_URL },
      });
      return [failed({ transportFailed: true }), timedOut, failed({ status: 404 })].map((cause) =>
        relayFailureReason(new Error("link failed", { cause }), mSource),
      );
    };

    for (const reason of reasons(RELAY_URL)) expect(reason).toContain("set the Relay URL");
    for (const reason of reasons("https://riparian.example.test")) {
      expect(reason).toContain(RELAY_URL);
      expect(reason).not.toContain("set the Relay URL");
    }
  });

  describe("On-Prem relay errors mapped to connection errors", () => {
    const failed = (
      fields: Partial<
        Pick<
          ManagedRelay.ManagedRelayRequestFailedError,
          "transportFailed" | "status" | "relayError"
        >
      >,
    ) =>
      mapManagedRelayError(
        new ManagedRelay.ManagedRelayRequestFailedError({
          action: "list relay-managed environments",
          cause: null,
          ...fields,
        }),
      );
    const unreachable = failed({ transportFailed: true });
    const timedOut = mapManagedRelayError(
      new ManagedRelay.ManagedRelayRequestTimeoutError({
        activity: "Relay environment listing",
        timeoutMs: 1,
        traceId: null,
      }),
    );
    const refused = failed({
      status: 401,
      relayError: new RelayAuthInvalidError({
        code: "auth_invalid",
        reason: "not_authorized",
        traceId: "trace-refused",
      }),
    });

    /** Stands in for the On-Prem desktop app, where each config read is a synchronous IPC call. */
    function stubDesktop(edition: "cloud" | "onprem") {
      const getRiparianServerConfig = vi.fn(() => ({
        serverUrl: "https://riparian.example.test",
        relayUrl: RELAY_URL,
      }));
      vi.stubGlobal("window", {
        desktopBridge: {
          riparianEdition: edition,
          getRiparianServerConfig,
        } as unknown as DesktopBridge,
      });
      return getRiparianServerConfig;
    }

    it("names the customer's relay only when it did not answer, reading config once", () => {
      const readConfig = stubDesktop("onprem");
      for (const error of [
        unreachable,
        timedOut,
        failed({ status: 404 }),
        failed({ status: 405 }),
      ]) {
        readConfig.mockClear();
        const message = onPremRelayErrorMessage(error, mSource);
        expect(message).toContain(RELAY_URL);
        expect(message).not.toContain("DNS or firewall");
        expect(readConfig).toHaveBeenCalledTimes(1);
      }

      readConfig.mockClear();
      for (const error of [null, undefined, refused, failed({ status: 500 })]) {
        expect(onPremRelayErrorMessage(error, mSource)).toBeNull();
      }
      expect(readConfig).not.toHaveBeenCalled();

      stubDesktop("cloud");
      expect(onPremRelayErrorMessage(unreachable, mSource)).toBeNull();
    });

    it("gives a saved machine the same advice while it fails or retries", () => {
      const connection = (
        phase: "backoff" | "blocked" | "connected",
        lastFailure: ConnectionAttemptError,
      ) => presentConnectionState({ ...AVAILABLE_CONNECTION_STATE, phase, lastFailure });
      const statusText = (value: ReturnType<typeof connection>) =>
        presentSavedCloudEnvironmentConnection(value, mSource).statusText;

      stubDesktop("onprem");
      for (const phase of ["backoff", "blocked"] as const) {
        expect(statusText(connection(phase, unreachable))).toBe(
          onPremRelayErrorMessage(unreachable, mSource),
        );
      }

      const unchanged = [
        connection("connected", unreachable),
        connection(
          "blocked",
          new ConnectionBlockedError({ reason: "unsupported", detail: "Update this app." }),
        ),
        connection(
          "backoff",
          new ConnectionTransientError({
            reason: "approval-pending",
            detail: "Approve this device on Mac mini.",
          }),
        ),
        connection(
          "backoff",
          new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
        ),
      ];
      for (const value of unchanged) {
        expect(statusText(value)).toBe(connectionStatusText(value, mSource));
      }

      stubDesktop("cloud");
      expect(statusText(connection("backoff", unreachable))).toContain("DNS or firewall");
    });
  });
});
