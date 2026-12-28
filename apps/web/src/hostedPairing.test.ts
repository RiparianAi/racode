import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildHostedPairingUrl,
  configuredHostedAppUrl,
  hasHostedPairingRequest,
  isHostedStaticApp,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://code.riparianai.dev/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });

  it("prefers hash tokens so generated hosted links do not put credentials in search params", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.example.com");

    const url = new URL(
      buildHostedPairingUrl({
        host: "https://backend.example.com:3773",
        token: "pairing-token",
        label: "Workstation",
      })!,
    );

    expect(url.origin).toBe("https://preview.example.com");
    expect(url.pathname).toBe("/pair");
    expect(url.searchParams.get("host")).toBe("https://backend.example.com:3773");
    expect(url.searchParams.get("label")).toBe("Workstation");
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.hash).toBe("#token=pairing-token");
  });

  it("keeps the Cloud default and its origin comparison", () => {
    vi.stubGlobal("window", { location: new URL("https://code.riparianai.dev/") });

    expect(configuredHostedAppUrl()).toBe("https://code.riparianai.dev");
    expect(isHostedStaticApp()).toBe(true);
    expect(isHostedStaticApp(new URL("http://127.0.0.1:3773/"))).toBe(false);
  });

  it.each([
    ["same origin", "https://code.example.org", "", "https://code.example.org"],
    [
      "split LAN ports",
      "http://192.168.1.50:8080",
      "http://192.168.1.50:8081",
      "http://192.168.1.50:8080",
    ],
    [
      "localhost",
      "http://localhost:8080",
      "https://riparian.example.org",
      "https://riparian.example.org",
    ],
    [
      ".localhost subdomain",
      "https://code.localhost",
      "https://riparian.example.org",
      "https://riparian.example.org",
    ],
    [
      ".localhost subdomain with a trailing dot",
      "https://code.localhost.",
      "https://riparian.example.org",
      "https://riparian.example.org",
    ],
    [
      "IPv4-mapped loopback",
      "https://[::ffff:127.0.0.1]",
      "https://riparian.example.org",
      "https://riparian.example.org",
    ],
    [
      "IPv4-mapped loopback in hex",
      "https://[::ffff:7f00:1]",
      "https://riparian.example.org",
      "https://riparian.example.org",
    ],
    [
      "IPv4-mapped LAN address",
      "https://[::ffff:192.168.1.50]",
      "https://riparian.example.org",
      "https://[::ffff:c0a8:132]",
    ],
    ["localhost without a server", "http://localhost:8080", "", "http://localhost:8080"],
    ["public HTTP", "http://code.example.org", "", null],
    ["upstream hosts", "https://app.t3.codes", "https://relay.t3.codes", null],
  ])("resolves the On-Prem web container origin: %s", (_name, page, authBaseUrl, expected) => {
    vi.stubGlobal("window", {
      location: new URL(page),
      __RIPARIAN_CONFIG__: { authMode: "riparian", authBaseUrl, relayUrl: "" },
    });

    expect(configuredHostedAppUrl()).toBe(expected);
    // The deployment decides this, even when no link origin is trusted.
    expect(isHostedStaticApp()).toBe(true);
  });

  it.each([
    ["configured", { serverUrl: "https://riparian.example.org" }, "https://riparian.example.org"],
    ["cleared", null, null],
  ])("uses only the On-Prem desktop app's server: %s", (_name, serverConfig, expected) => {
    vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "latest");
    vi.stubGlobal("window", {
      location: new URL("http://127.0.0.1:3773/"),
      desktopBridge: { riparianEdition: "onprem", getRiparianServerConfig: () => serverConfig },
    });

    expect(configuredHostedAppUrl()).toBe(expected);
    expect(isHostedStaticApp()).toBe(false);
  });

  it.each([
    ["LAN", "http://10.0.0.5:3773", "http://10.0.0.5:3773"],
    ["reverse proxy", "https://proxy.example.org", "https://proxy.example.org"],
    ["unconfigured", "http://10.0.0.5:3773", ""],
  ])("keeps On-Prem `racode serve` on its local backend: %s", (_name, page, authBaseUrl) => {
    vi.stubEnv("VITE_RIPARIAN_AUTH_MODE", "riparian");
    vi.stubEnv("VITE_RIPARIAN_AUTH_BASE_URL", authBaseUrl);
    vi.stubGlobal("window", { location: new URL(page), __RIPARIAN_CONFIG__: {} });

    expect(configuredHostedAppUrl()).toBe(authBaseUrl || null);
    expect(isHostedStaticApp()).toBe(false);
  });
});
