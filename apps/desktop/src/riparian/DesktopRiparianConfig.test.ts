import { describe, expect, it } from "vite-plus/test";

import {
  RIPARIAN_ONPREM_OWNED_ENV_NAMES,
  desktopProviderAuthReturnUrlOptions,
  resolveDesktopManualUpdateDownloadUrl,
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

describe("desktopProviderAuthReturnUrlOptions", () => {
  const stage = "https://code.riparianai.dev";
  const origins = (...args: Parameters<typeof desktopProviderAuthReturnUrlOptions>) =>
    desktopProviderAuthReturnUrlOptions(...args).allowedOrigins;

  it("trusts Cloud's runtime hosted app, then the built-in one", () => {
    expect(desktopProviderAuthReturnUrlOptions("cloud", {}, {}, stage)).toEqual({
      allowedOrigins: [stage],
      allowDefaultHostedOrigin: true,
    });
    const runtime = { T3CODE_HOSTED_APP_URL: "http://localhost:5173" };
    expect(origins("cloud", {}, runtime, stage)).toEqual(["http://localhost:5173"]);
    expect(origins("cloud", {}, { T3CODE_HOSTED_APP_URL: " " }, stage)).toEqual([stage]);
    expect(origins("cloud", { riparianServerUrl: "https://a.example.com" }, env, "")).toEqual([]);
    for (const value of ["http://10.0.0.5:8080", "https://user:pass@code.riparianai.dev"]) {
      expect(origins("cloud", {}, { T3CODE_HOSTED_APP_URL: value }, stage), value).toEqual([]);
    }
  });

  it("trusts only the current On-Prem server, never a hosted app", () => {
    const hosted = { ...env, T3CODE_HOSTED_APP_URL: stage };
    expect(desktopProviderAuthReturnUrlOptions("onprem", {}, hosted, stage)).toEqual({
      allowedOrigins: ["https://env.example.com"],
      allowDefaultHostedOrigin: false,
    });
    const saved = { riparianServerUrl: "http://10.0.0.5:8080" };
    expect(origins("onprem", saved, hosted, stage)).toEqual(["http://10.0.0.5:8080"]);
    expect(origins("onprem", { riparianServerUrl: null }, hosted, stage)).toEqual([]);
    expect(origins("onprem", {}, { RIPARIAN_SERVER_URL: "https://app.t3.codes" }, stage)).toEqual(
      [],
    );
  });
});

describe("resolveDesktopManualUpdateDownloadUrl", () => {
  const resolve = (
    input: Partial<Parameters<typeof resolveDesktopManualUpdateDownloadUrl>[0]> = {},
  ) =>
    resolveDesktopManualUpdateDownloadUrl({
      edition: "cloud",
      channel: "latest",
      settings: {},
      env: {},
      bakedFeedUrl: "https://app.riparianai.dev/releases/t3code",
      ...input,
    });

  it("opens the site behind Cloud's own feed", () => {
    expect(resolve()).toBe("https://app.riparianai.dev/");
    expect(resolve({ bakedFeedUrl: "https://app.riparian.ai/releases/t3code" })).toBe(
      "https://app.riparian.ai/",
    );
    for (const bakedFeedUrl of ["", "not a url", "http://a.example.com", "https://[::1]:4141"]) {
      expect(resolve({ bakedFeedUrl }), bakedFeedUrl).toBe("https://app.riparianai.dev");
    }
  });

  it("opens only the configured On-Prem server, never a Cloud page", () => {
    expect(resolve({ edition: "onprem", env })).toBe("https://env.example.com/");
    const settings = { riparianServerUrl: "http://10.0.0.5:8080" };
    expect(resolve({ edition: "onprem", env, settings })).toBe("http://10.0.0.5:8080/");
    expect(resolve({ edition: "onprem" })).toBeNull();
    expect(resolve({ edition: "onprem", env, settings: { riparianServerUrl: null } })).toBeNull();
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
      T3CODE_RELEASE_BASE_URL: "https://a.example.com/releases/t3code",
    });
    expect(withEnvPatch({ PATH: "/usr/bin", T3CODE_CLERK_PUBLISHABLE_KEY: "pk" }, patch)).toEqual({
      PATH: "/usr/bin",
      RIPARIAN_EDITION: "onprem",
      RIPARIAN_AUTH_MODE: "riparian",
      T3CODE_SELF_HOSTED_RELAY: "1",
      RIPARIAN_SERVER_URL: "https://a.example.com",
      RIPARIAN_AUTH_BASE_URL: "https://a.example.com",
      T3CODE_RELAY_URL: "https://a.example.com:8091",
      T3CODE_RELEASE_BASE_URL: "https://a.example.com/releases/t3code",
    });
  });

  it("removes an inherited update feed when no On-Prem server is configured", () => {
    const patch = riparianBackendEnvPatch(
      "onprem",
      { serverUrl: null, relayUrl: null },
      { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/releases/t3code" },
    );
    expect(patch).toHaveProperty("T3CODE_RELEASE_BASE_URL", undefined);
    expect(
      withEnvPatch({ T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/x" }, patch),
    ).not.toHaveProperty("T3CODE_RELEASE_BASE_URL");
    expect(RIPARIAN_ONPREM_OWNED_ENV_NAMES).toContain("T3CODE_RELEASE_BASE_URL");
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
