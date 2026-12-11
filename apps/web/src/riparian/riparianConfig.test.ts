import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../cloud/publicConfig";
import {
  isRiparianOnPremMode,
  resolveRiparianConfig,
  resolveRiparianDesktopDownloadUrl,
  resolveRiparianInstallCommands,
  RIPARIAN_CONFIG_STORAGE_KEY,
} from "./riparianConfig";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("riparianConfig", () => {
  it("defaults to clerk mode when no Riparian config is present", () => {
    expect(resolveRiparianConfig()).toEqual({
      authMode: "clerk",
      authBaseUrl: "",
      relayUrl: "",
    });
    expect(isRiparianOnPremMode()).toBe(false);
  });

  it("reads runtime config from window.__RIPARIAN_CONFIG__ and enables on-prem cloud config without Clerk keys", () => {
    vi.stubGlobal("window", {
      location: new URL("http://192.168.1.50:8080/"),
      __RIPARIAN_CONFIG__: {
        authMode: "riparian",
        authBaseUrl: "http://192.168.1.50:8081/",
        relayUrl: "http://192.168.1.50:8787/",
      },
    });

    expect(isRiparianOnPremMode()).toBe(true);
    expect(resolveRiparianConfig()).toEqual({
      authMode: "riparian",
      authBaseUrl: "http://192.168.1.50:8081",
      relayUrl: "http://192.168.1.50:8787",
    });
    expect(resolveCloudPublicConfig()).toMatchObject({
      clerkPublishableKey: null,
      clerkJwtTemplate: "riparian",
      relayUrl: "http://192.168.1.50:8787",
    });
    expect(hasCloudPublicConfig()).toBe(true);
  });

  it("falls back to localStorage config when window.__RIPARIAN_CONFIG__ is empty", () => {
    const store = new Map<string, string>([
      [
        RIPARIAN_CONFIG_STORAGE_KEY,
        JSON.stringify({
          authMode: "riparian",
          authBaseUrl: "http://riparian.local:9000",
          relayUrl: "http://riparian.local:8787",
        }),
      ],
    ]);
    vi.stubGlobal("window", {
      location: new URL("http://riparian.local/"),
      __RIPARIAN_CONFIG__: {},
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
      },
    });

    expect(isRiparianOnPremMode()).toBe(true);
    expect(resolveRiparianConfig()).toEqual({
      authMode: "riparian",
      authBaseUrl: "http://riparian.local:9000",
      relayUrl: "http://riparian.local:8787",
    });
    expect(hasCloudPublicConfig()).toBe(true);
  });

  it("rejects public HTTP relay URLs even in riparian on-prem mode", () => {
    vi.stubGlobal("window", {
      location: new URL("https://riparian.example.com/"),
      __RIPARIAN_CONFIG__: {
        authMode: "riparian",
        authBaseUrl: "https://auth.example.com",
        relayUrl: "http://relay.example.com",
      },
    });

    expect(resolveCloudPublicConfig().relayUrl).toBeNull();
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("falls back to Riparian install scripts and RA Code releases without a configured host", () => {
    expect(resolveRiparianInstallCommands("t3 connect")).toEqual({
      unixInstall: "curl -fsSL https://app.riparianai.dev/releases/t3code/install.sh | sh",
      windowsInstall: "irm https://app.riparianai.dev/releases/t3code/install.ps1 | iex",
      command: "t3 connect",
    });
    expect(resolveRiparianDesktopDownloadUrl()).toBe(
      "https://github.com/RiparianAi/racode/releases",
    );
  });

  it("prefers a customer-hosted install base and download URL over the Riparian defaults", () => {
    vi.stubGlobal("window", {
      location: new URL("https://riparian.customer.internal/"),
      __RIPARIAN_CONFIG__: {
        installBaseUrl: "https://riparian.customer.internal/",
        desktopDownloadUrl: "https://downloads.customer.internal/racode",
      },
    });

    expect(resolveRiparianInstallCommands("t3 serve")).toEqual({
      unixInstall: "curl -fsSL https://riparian.customer.internal/releases/t3code/install.sh | sh",
      windowsInstall: "irm https://riparian.customer.internal/releases/t3code/install.ps1 | iex",
      command: "t3 serve",
    });
    expect(resolveRiparianDesktopDownloadUrl()).toBe("https://downloads.customer.internal/racode");
  });

  it("uses Riparian install URLs and custom relay URL in clerk cloud mode when configured", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.riparianai.dev");
    vi.stubEnv("VITE_RIPARIAN_INSTALL_BASE_URL", "https://app.riparianai.dev/");

    expect(resolveRiparianInstallCommands("t3 connect")).toEqual({
      unixInstall: "curl -fsSL https://app.riparianai.dev/releases/t3code/install.sh | sh",
      windowsInstall: "irm https://app.riparianai.dev/releases/t3code/install.ps1 | iex",
      command: "T3CODE_RELAY_URL=https://relay.riparianai.dev t3 connect",
    });
    expect(resolveRiparianDesktopDownloadUrl()).toBe("https://app.riparianai.dev/");
  });

  it("gives an On-Prem t3 connect command that signs in to Riparian and pairs over the LAN", () => {
    vi.stubGlobal("window", {
      location: new URL("http://192.168.1.50:8080/"),
      __RIPARIAN_CONFIG__: {
        authMode: "riparian",
        authBaseUrl: "http://192.168.1.50:8080/",
        relayUrl: "http://192.168.1.50:8091/",
      },
    });

    expect(resolveRiparianInstallCommands("t3 connect").command).toBe(
      "RIPARIAN_AUTH_MODE=riparian RIPARIAN_AUTH_BASE_URL=http://192.168.1.50:8080 " +
        "T3CODE_RELAY_URL=http://192.168.1.50:8091 T3CODE_SELF_HOSTED_RELAY=1 " +
        "T3CODE_CONNECT_ENDPOINT_URL=http://<this-machine-ip>:3773 t3 up --connect --lan",
    );
  });
});
