import { describe, expect, it } from "vite-plus/test";

import {
  resolveRiparianServerConfig,
  riparianBackendEnvPatch,
  riparianPreservedOrigins,
  withEnvPatch,
} from "./DesktopRiparianConfig.ts";

const env = {
  RIPARIAN_SERVER_URL: "https://env.example.com/",
  T3CODE_RELAY_URL: "https://relay.env.example.com",
};

describe("resolveRiparianServerConfig", () => {
  it("falls back to the environment while nothing is saved", () => {
    expect(resolveRiparianServerConfig({}, env)).toEqual({
      serverUrl: "https://env.example.com",
      relayUrl: "https://relay.env.example.com",
    });
    expect(
      resolveRiparianServerConfig({}, { RIPARIAN_AUTH_BASE_URL: "http://10.1.2.3:8090" }),
    ).toEqual({ serverUrl: "http://10.1.2.3:8090", relayUrl: "http://10.1.2.3:8090" });
    expect(resolveRiparianServerConfig({}, {})).toEqual({ serverUrl: null, relayUrl: null });
  });

  it("ignores environment values that are not a secure Riparian origin", () => {
    expect(
      resolveRiparianServerConfig({}, { RIPARIAN_SERVER_URL: "http://riparian.example.com" }),
    ).toEqual({ serverUrl: null, relayUrl: null });
  });

  it("lets a saved server win over the environment and default the relay to itself", () => {
    expect(
      resolveRiparianServerConfig({ riparianServerUrl: "https://saved.example.com" }, env),
    ).toEqual({ serverUrl: "https://saved.example.com", relayUrl: "https://saved.example.com" });
    expect(
      resolveRiparianServerConfig(
        {
          riparianServerUrl: "https://saved.example.com",
          riparianRelayUrl: "https://saved.example.com:8091",
        },
        env,
      ),
    ).toEqual({
      serverUrl: "https://saved.example.com",
      relayUrl: "https://saved.example.com:8091",
    });
  });

  it("keeps a cleared server cleared", () => {
    expect(resolveRiparianServerConfig({ riparianServerUrl: null }, env)).toEqual({
      serverUrl: null,
      relayUrl: null,
    });
  });
});

describe("riparianBackendEnvPatch", () => {
  it("changes nothing for Cloud", () => {
    expect(
      riparianBackendEnvPatch(
        "cloud",
        { serverUrl: "https://a.example.com", relayUrl: null },
        { T3CODE_CLERK_PUBLISHABLE_KEY: "pk" },
      ),
    ).toEqual({});
  });

  it("sets On-Prem auth and server values and removes every Cloud value", () => {
    const patch = riparianBackendEnvPatch(
      "onprem",
      { serverUrl: "https://a.example.com", relayUrl: "https://a.example.com:8091" },
      {
        T3CODE_CLERK_PUBLISHABLE_KEY: "pk",
        VITE_CLERK_JWT_TEMPLATE: "tpl",
        VITE_HOSTED_APP_URL: "https://app.example.com",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://otel.example.com",
        PATH: "/usr/bin",
      },
    );
    expect(patch).toEqual({
      T3CODE_CLERK_PUBLISHABLE_KEY: undefined,
      VITE_CLERK_JWT_TEMPLATE: undefined,
      VITE_HOSTED_APP_URL: undefined,
      T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: undefined,
      RIPARIAN_EDITION: "onprem",
      RIPARIAN_AUTH_MODE: "riparian",
      T3CODE_SELF_HOSTED_RELAY: "1",
      RIPARIAN_SERVER_URL: "https://a.example.com",
      RIPARIAN_AUTH_BASE_URL: "https://a.example.com",
      T3CODE_RELAY_URL: "https://a.example.com:8091",
    });
    expect(withEnvPatch({ PATH: "/usr/bin", T3CODE_CLERK_PUBLISHABLE_KEY: "pk" }, patch)).toEqual({
      PATH: "/usr/bin",
      RIPARIAN_EDITION: "onprem",
      RIPARIAN_AUTH_MODE: "riparian",
      T3CODE_SELF_HOSTED_RELAY: "1",
      RIPARIAN_SERVER_URL: "https://a.example.com",
      RIPARIAN_AUTH_BASE_URL: "https://a.example.com",
      T3CODE_RELAY_URL: "https://a.example.com:8091",
    });
  });
});

describe("riparianPreservedOrigins", () => {
  it("lists On-Prem's server and relay once, and nothing for Cloud", () => {
    const settings = {
      riparianServerUrl: "https://a.example.com",
      riparianRelayUrl: "https://a.example.com:8091",
    };
    expect(riparianPreservedOrigins("onprem", settings, {})).toEqual([
      "https://a.example.com",
      "https://a.example.com:8091",
    ]);
    expect(
      riparianPreservedOrigins("onprem", { riparianServerUrl: "https://a.example.com" }, {}),
    ).toEqual(["https://a.example.com"]);
    expect(riparianPreservedOrigins("cloud", settings, {})).toEqual([]);
  });
});
