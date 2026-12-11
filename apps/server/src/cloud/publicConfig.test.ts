import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  computeHasCloudPublicConfig,
  makeAgentApprovalAppUrlConfig,
  makeCloudCliOAuthConfig,
  makeHostedAppUrlConfig,
  resolveConnectEndpointUrl,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("allows self-hosted relay cloud config without Clerk credentials when T3CODE_SELF_HOSTED_RELAY=1", () => {
  assert.equal(
    computeHasCloudPublicConfig({
      T3CODE_RELAY_URL: "http://192.168.1.50:8787",
      T3CODE_SELF_HOSTED_RELAY: "1",
    }),
    true,
  );
  assert.equal(
    computeHasCloudPublicConfig({
      T3CODE_RELAY_URL: "http://192.168.1.50:8787",
    }),
    false,
  );
  assert.equal(
    computeHasCloudPublicConfig({
      T3CODE_RELAY_URL: "http://public.example.com",
      T3CODE_SELF_HOSTED_RELAY: "1",
    }),
    false,
  );
});

it("resolves T3CODE_CONNECT_ENDPOINT_URL direct LAN/VPN origin", () => {
  assert.equal(
    resolveConnectEndpointUrl({ T3CODE_CONNECT_ENDPOINT_URL: "http://192.168.1.10:3773/" }),
    "http://192.168.1.10:3773",
  );
  assert.equal(
    resolveConnectEndpointUrl({ T3CODE_CONNECT_ENDPOINT_URL: "https://devbox.ts.net:3773" }),
    "https://devbox.ts.net:3773",
  );
  assert.equal(
    resolveConnectEndpointUrl({ T3CODE_CONNECT_ENDPOINT_URL: "http://192.168.1.10:3773/path" }),
    null,
  );
});

it.effect("hosted app URLs prefer runtime env, then the build-time origin, then upstream", () =>
  Effect.gen(function* () {
    const buildTimeFallback = "https://code.example.test";

    assert.equal(
      yield* makeHostedAppUrlConfig(buildTimeFallback).pipe(provideEnv({})),
      "https://code.example.test",
    );
    assert.equal(
      yield* makeHostedAppUrlConfig(buildTimeFallback).pipe(
        provideEnv({ T3CODE_HOSTED_APP_URL: "https://runtime.example.test/" }),
      ),
      "https://runtime.example.test",
    );
    assert.equal(yield* makeHostedAppUrlConfig("").pipe(provideEnv({})), "https://app.t3.codes");

    assert.equal(
      yield* makeAgentApprovalAppUrlConfig({ buildTimeFallback, nightly: true }).pipe(
        provideEnv({}),
      ),
      "https://code.example.test",
    );
    assert.equal(
      yield* makeAgentApprovalAppUrlConfig({ buildTimeFallback: "", nightly: true }).pipe(
        provideEnv({}),
      ),
      "https://nightly.app.t3.codes",
    );
    assert.equal(
      yield* makeAgentApprovalAppUrlConfig({ buildTimeFallback: "", nightly: false }).pipe(
        provideEnv({}),
      ),
      "https://app.t3.codes",
    );
  }),
);

it.effect("rejects hosted app URLs that are not HTTPS origins", () =>
  Effect.gen(function* () {
    for (const value of ["http://code.example.test", "https://code.example.test/connect"]) {
      const exit = yield* Effect.exit(
        makeHostedAppUrlConfig("").pipe(provideEnv({ T3CODE_HOSTED_APP_URL: value })),
      );
      assert.isTrue(Exit.isFailure(exit), value);
    }
  }),
);
