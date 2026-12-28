import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import {
  computeHasCloudPublicConfig,
  makeCliOAuthConfig,
  makeCloudCliOAuthConfig,
  makeHostedAppUrlConfig,
  makeOptionalCliOAuthConfig,
  optionalRelayUrlConfig,
  relayUrlConfig,
  resolveConnectEndpointUrl,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";
import {
  effectiveOnPremEnv,
  isRiparianAuthMode,
  isVerificationUriOnOrigin,
  normalizeRiparianAuthBaseUrl,
} from "./riparianCliAuth.ts";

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

it.effect(
  "hosted app URLs prefer runtime env, then the build-time origin, then Riparian Stage",
  () =>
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
      assert.equal(
        yield* makeHostedAppUrlConfig("").pipe(provideEnv({})),
        "https://code.riparianai.dev",
      );
      assert.equal(yield* relayUrlConfig.pipe(provideEnv({})), "https://relay.riparianai.dev");
    }),
);

it.effect("On-Prem ignores Cloud links, including credentials from a Cloud build", () =>
  Effect.gen(function* () {
    const env = {
      RIPARIAN_EDITION: "onprem",
      T3CODE_HOSTED_APP_URL: "https://code.riparianai.dev",
    };
    const config = makeHostedAppUrlConfig("https://code.riparian.ai");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(config.pipe(provideEnv(env)))));
    assert.equal(
      yield* config.pipe(
        provideEnv({ ...env, RIPARIAN_AUTH_BASE_URL: "https://customer.internal" }),
      ),
      "https://customer.internal",
    );
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          relayUrlConfig.pipe(provideEnv({ T3CODE_RELAY_URL: "https://relay.t3.codes" })),
        ),
      ),
    );
  }),
);

it.effect("rejects hosted app URLs that are not HTTPS origins", () =>
  Effect.gen(function* () {
    for (const value of [
      "http://code.example.test",
      "https://code.example.test/connect",
      "https://app.t3.codes",
      "https://nightly.app.t3.codes.",
    ]) {
      const exit = yield* Effect.exit(
        makeHostedAppUrlConfig("").pipe(provideEnv({ T3CODE_HOSTED_APP_URL: value })),
      );
      assert.isTrue(Exit.isFailure(exit), value);
    }
  }),
);

const clerkFallback = makeCloudCliOAuthConfig({
  clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
  clerkCliOAuthClientIdFallback: "oauth_client_embedded",
});

it.effect("derives Riparian device sign-in endpoints in On-Prem mode, with no Clerk keys", () =>
  Effect.gen(function* () {
    const config = yield* makeCliOAuthConfig(clerkFallback).pipe(
      provideEnv({
        RIPARIAN_AUTH_MODE: "riparian",
        RIPARIAN_AUTH_BASE_URL: "https://riparian.acme.test/",
      }),
    );
    assert.deepEqual(config, {
      provider: "riparian",
      authOrigin: "https://riparian.acme.test",
      deviceAuthorizationEndpoint: "https://riparian.acme.test/api/v1/auth/device/start",
      tokenEndpoint: "https://riparian.acme.test/api/v1/auth/device/token",
      logoutEndpoint: "https://riparian.acme.test/api/v1/auth/logout",
      clientId: "t3-connect",
    });
  }),
);

it.effect("keeps Clerk in Cloud mode", () =>
  Effect.gen(function* () {
    const config = yield* makeCliOAuthConfig(clerkFallback).pipe(provideEnv({}));
    assert.equal(config.provider, "clerk");
    assert.equal(config.tokenEndpoint, "https://clerk.example.test/oauth/token");
  }),
);

it.effect("fails closed in On-Prem mode without a valid Riparian server URL", () =>
  Effect.gen(function* () {
    for (const env of [
      { RIPARIAN_AUTH_MODE: "riparian" },
      { RIPARIAN_EDITION: "onprem" },
      { T3CODE_SELF_HOSTED_RELAY: "1" },
      { RIPARIAN_AUTH_MODE: "riparian", RIPARIAN_AUTH_BASE_URL: "not a url" },
      { RIPARIAN_AUTH_MODE: "riparian", RIPARIAN_AUTH_BASE_URL: "http://public.example.com" },
      { RIPARIAN_AUTH_MODE: "riparian", RIPARIAN_AUTH_BASE_URL: "https://riparian.acme.test/app" },
    ]) {
      const result = yield* makeCliOAuthConfig(clerkFallback).pipe(provideEnv(env), Effect.exit);
      assert.equal(result._tag, "Failure", JSON.stringify(env));
    }
  }),
);

it.effect("never falls back to the build's relay in On-Prem mode", () =>
  Effect.gen(function* () {
    const missing = yield* relayUrlConfig.pipe(
      provideEnv({ RIPARIAN_AUTH_MODE: "riparian", RIPARIAN_AUTH_BASE_URL: "https://r.acme.test" }),
      Effect.exit,
    );
    assert.equal(missing._tag, "Failure");
    const lan = yield* relayUrlConfig.pipe(
      provideEnv({ T3CODE_SELF_HOSTED_RELAY: "1", T3CODE_RELAY_URL: "http://10.0.0.5:8091" }),
    );
    assert.equal(lan, "http://10.0.0.5:8091");
  }),
);

it.effect("tells a missing On-Prem auth or relay URL from an invalid one", () =>
  Effect.gen(function* () {
    const read = (env: Record<string, string>) =>
      Effect.all([
        Effect.exit(makeOptionalCliOAuthConfig(clerkFallback)),
        Effect.exit(optionalRelayUrlConfig),
      ]).pipe(provideEnv({ RIPARIAN_AUTH_MODE: "riparian", ...env }));

    for (const env of [{}, { RIPARIAN_AUTH_BASE_URL: " ", T3CODE_RELAY_URL: " " }]) {
      const [auth, relay] = yield* read(env);
      assert.deepEqual(auth, Exit.succeed(Option.none()));
      assert.deepEqual(relay, Exit.succeed(Option.none()));
    }

    const [invalidAuth, invalidRelay] = yield* read({
      RIPARIAN_AUTH_BASE_URL: "http://public.example.com",
      T3CODE_RELAY_URL: "http://public.example.com",
    });
    assert.isTrue(Exit.isFailure(invalidAuth));
    assert.isTrue(Exit.isFailure(invalidRelay));

    const [auth, relay] = yield* read({
      RIPARIAN_AUTH_BASE_URL: "https://riparian.acme.test",
      T3CODE_RELAY_URL: "http://10.0.0.5:8091/",
    });
    assert.isTrue(Exit.isSuccess(auth) && Option.isSome(auth.value));
    assert.deepEqual(relay, Exit.succeed(Option.some("http://10.0.0.5:8091")));
  }),
);

it("treats RIPARIAN_AUTH_MODE as On-Prem even without a relay URL yet", () => {
  assert.equal(computeHasCloudPublicConfig({ RIPARIAN_AUTH_MODE: "riparian" }), true);
  assert.equal(isRiparianAuthMode({ RIPARIAN_AUTH_MODE: "clerk" }, {}), false);
  assert.equal(
    isRiparianAuthMode(
      { T3CODE_SELF_HOSTED_RELAY: "1", RIPARIAN_AUTH_BASE_URL: "https://r.acme.test" },
      {},
    ),
    true,
  );
  assert.equal(isRiparianAuthMode({}, { RIPARIAN_AUTH_MODE: "riparian" }), true);
  assert.equal(isRiparianAuthMode({ T3CODE_SELF_HOSTED_RELAY: "true" }, {}), true);
  assert.equal(isRiparianAuthMode({}, {}), false);
});

it("signs in with Riparian, never Clerk, whenever the edition is On-Prem", () => {
  assert.equal(isRiparianAuthMode({ RIPARIAN_EDITION: "onprem" }, {}), true);
  assert.equal(
    isRiparianAuthMode(
      { RIPARIAN_AUTH_MODE: "clerk" },
      { RIPARIAN_AUTH_MODE: "riparian", T3CODE_SELF_HOSTED_RELAY: "1" },
    ),
    true,
  );
  assert.equal(computeHasCloudPublicConfig({ RIPARIAN_EDITION: "onprem" }), true);
});

it("normalizes Riparian server URLs and checks verification URIs against them", () => {
  assert.equal(normalizeRiparianAuthBaseUrl("https://r.acme.test/"), "https://r.acme.test");
  assert.equal(
    normalizeRiparianAuthBaseUrl("http://192.168.1.20:8080"),
    "http://192.168.1.20:8080",
  );
  assert.equal(normalizeRiparianAuthBaseUrl("http://r.acme.test"), null);
  assert.equal(normalizeRiparianAuthBaseUrl("https://user:pw@r.acme.test"), null);
  assert.equal(
    isVerificationUriOnOrigin("https://r.acme.test/auth/device", "https://r.acme.test"),
    true,
  );
  assert.equal(
    isVerificationUriOnOrigin("https://evil.test/auth/device", "https://r.acme.test"),
    false,
  );
  assert.equal(isVerificationUriOnOrigin("javascript:alert(1)", "https://r.acme.test"), false);
});

it("layers the shell over service.env over the build", () => {
  assert.deepEqual(
    effectiveOnPremEnv(
      { T3CODE_RELAY_URL: "http://10.0.0.9:8091" },
      { T3CODE_RELAY_URL: "http://10.0.0.5:8091", RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080" },
      { RIPARIAN_AUTH_MODE: "riparian", RIPARIAN_AUTH_BASE_URL: "https://build.example" },
    ),
    {
      T3CODE_RELAY_URL: "http://10.0.0.9:8091",
      RIPARIAN_AUTH_MODE: "riparian",
      RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080",
    },
  );
});

it("never exports relay traces from an On-Prem server", () => {
  const tracing = {
    tracesUrl: "https://traces.example.com",
    tracesDataset: "relay",
    tracesToken: "token",
  };
  assert.deepEqual(resolveRelayClientTracingConfig({}, tracing), {
    ...tracing,
    tracesUrl: "https://traces.example.com/",
  });
  for (const env of [
    { RIPARIAN_EDITION: "onprem" },
    { RIPARIAN_AUTH_MODE: "riparian" },
    { T3CODE_SELF_HOSTED_RELAY: "1" },
  ]) {
    assert.isNull(resolveRelayClientTracingConfig(env, tracing));
  }
});
