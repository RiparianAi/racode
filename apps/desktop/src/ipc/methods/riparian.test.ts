// oxlint-disable t3code/no-mock-soup-in-tests -- pre-existing Riparian fork tests using Layer.mock
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { expect, it as vitestIt } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import {
  getRiparianServerConfig,
  riparianAuthRequest,
  sendRiparianAuthRequest,
  setRiparianServerConfig,
} from "./riparian.ts";

const layerFor = (riparianEdition: "cloud" | "onprem", relaunchReasons: Array<string> = []) =>
  Layer.mergeAll(
    DesktopAppSettings.layerTest(),
    Layer.succeed(
      DesktopEnvironment.DesktopEnvironment,
      DesktopEnvironment.DesktopEnvironment.of({
        riparianEdition,
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.mock(DesktopLifecycle.DesktopLifecycle, {
      relaunch: (reason) =>
        Effect.sync(() => {
          relaunchReasons.push(reason);
        }),
    }),
    Layer.mock(DesktopUpdates.DesktopUpdates, {
      invalidateFeed: Effect.sync(() => {
        relaunchReasons.push("invalidate-update-feed");
      }),
    }),
    Layer.succeed(HostProcess.Environment, {
      RIPARIAN_SERVER_URL: "https://ambient.example.com",
    }),
    DesktopShutdown.layer,
    DesktopState.layer,
    Layer.mock(DesktopWindow.DesktopWindow, {}),
    Layer.mock(ElectronApp.ElectronApp, {}),
    Layer.mock(ElectronTheme.ElectronTheme, {}),
  );

describe("Riparian server config IPC", () => {
  it.effect("saves, relaunches once per change, and keeps a cleared server cleared", () => {
    const relaunchReasons: Array<string> = [];
    return Effect.gen(function* () {
      assert.deepEqual(yield* getRiparianServerConfig.handler(), {
        serverUrl: "https://ambient.example.com",
        relayUrl: "https://ambient.example.com",
      });
      const saved = yield* setRiparianServerConfig.handler({
        serverUrl: " https://riparian.corp.internal:8090/ ",
        relayUrl: "https://riparian.corp.internal:8091",
      });
      assert.deepEqual(saved, {
        serverUrl: "https://riparian.corp.internal:8090",
        relayUrl: "https://riparian.corp.internal:8091",
      });
      yield* setRiparianServerConfig.handler(saved);
      // The update feed is dropped before the relaunch, and only when the server changed.
      assert.deepEqual(relaunchReasons, [
        "invalidate-update-feed",
        "riparian-server-config-changed",
      ]);

      const cleared = yield* setRiparianServerConfig.handler({ serverUrl: null, relayUrl: null });
      assert.deepEqual(cleared, { serverUrl: null, relayUrl: null });
      assert.deepEqual(yield* getRiparianServerConfig.handler(), cleared);
      const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
      assert.strictEqual(settings.riparianServerUrl, null);
    }).pipe(Effect.provide(layerFor("onprem", relaunchReasons)));
  });

  it.effect("rejects public HTTP, upstream and malformed servers", () =>
    Effect.gen(function* () {
      for (const serverUrl of [
        "http://riparian.example.com",
        "https://app.t3.codes",
        "https://riparian.example.com/path",
        "not a url",
      ]) {
        const exit = yield* Effect.exit(
          setRiparianServerConfig.handler({ serverUrl, relayUrl: null }),
        );
        assert.isTrue(Exit.isFailure(exit), serverUrl);
      }
      const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
      assert.isUndefined(settings.riparianServerUrl);
    }).pipe(Effect.provide(layerFor("onprem"))),
  );

  it.effect("refuses every Riparian server call on Cloud", () =>
    Effect.gen(function* () {
      assert.isNull(yield* getRiparianServerConfig.handler());
      const set = yield* Effect.exit(
        setRiparianServerConfig.handler({ serverUrl: "https://a.example.com", relayUrl: null }),
      );
      assert.isTrue(Exit.isFailure(set));
      const request = yield* Effect.exit(
        riparianAuthRequest.handler({ path: "/api/v1/auth/status", method: "GET" }),
      );
      assert.isTrue(Exit.isFailure(request));
    }).pipe(Effect.provide(layerFor("cloud"))),
  );
});

describe("sendRiparianAuthRequest", () => {
  const recorder = () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 200 });
    };
    return { calls, fetch };
  };

  vitestIt("sends allowlisted requests to the configured server with a bearer token", async () => {
    const { calls, fetch } = recorder();
    const response = await sendRiparianAuthRequest(
      {
        path: "/api/v1/auth/relay-token",
        method: "GET",
        sessionToken: "session-1",
        serverUrl: "https://riparian.corp.internal",
      },
      { serverUrl: "https://riparian.corp.internal", fetch },
    );
    expect(response).toEqual({ status: 200, body: '{"ok":true}' });
    expect(calls[0]?.url).toBe("https://riparian.corp.internal/api/v1/auth/relay-token");
    expect(calls[0]?.init.redirect).toBe("error");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer session-1");
  });

  vitestIt("refuses a request meant for a server that is no longer configured", async () => {
    const { calls, fetch } = recorder();
    for (const request of [
      {
        path: "/api/v1/auth/relay-token",
        method: "GET",
        sessionToken: "session-a",
        serverUrl: "https://a.example.com",
      },
      { path: "/api/v1/auth/relay-token", method: "GET", sessionToken: "session-a" },
      {
        path: "/api/v1/auth/login",
        method: "POST",
        body: "{}",
        serverUrl: "https://a.example.com",
      },
    ] as const) {
      await expect(
        sendRiparianAuthRequest(request, { serverUrl: "https://b.example.com", fetch }),
      ).rejects.toThrow(/server changed/);
    }
    expect(calls).toHaveLength(0);
  });

  vitestIt("probes an unsaved server only for status and never with a token", async () => {
    const { calls, fetch } = recorder();
    await sendRiparianAuthRequest(
      {
        path: "/api/v1/auth/status",
        method: "GET",
        candidateServerUrl: "http://10.0.0.5:8090/",
      },
      { serverUrl: null, fetch },
    );
    expect(calls[0]?.url).toBe("http://10.0.0.5:8090/api/v1/auth/status");
    for (const request of [
      {
        path: "/api/v1/auth/login",
        method: "POST",
        candidateServerUrl: "https://other.example.com",
      },
      {
        path: "/api/v1/auth/status",
        method: "GET",
        candidateServerUrl: "https://other.example.com",
        sessionToken: "session-1",
      },
      { path: "/api/v1/auth/status", method: "GET", candidateServerUrl: "http://public.example" },
    ] as const) {
      await expect(
        sendRiparianAuthRequest(request, { serverUrl: "https://riparian.corp.internal", fetch }),
      ).rejects.toThrow();
    }
    expect(calls).toHaveLength(1);
  });

  vitestIt("refuses requests without a server and methods the endpoint does not take", async () => {
    const { calls, fetch } = recorder();
    await expect(
      sendRiparianAuthRequest(
        { path: "/api/v1/auth/status", method: "GET" },
        { serverUrl: null, fetch },
      ),
    ).rejects.toThrow(/No Riparian server/);
    await expect(
      sendRiparianAuthRequest(
        { path: "/api/v1/auth/login", method: "GET", serverUrl: "https://riparian.corp.internal" },
        { serverUrl: "https://riparian.corp.internal", fetch },
      ),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});
