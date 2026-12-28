import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../cloud/publicConfig";
import {
  isRiparianOnPremMode,
  resolveProviderAuthReturnUrlOptions,
  resolveRiparianConfig,
  resolveRiparianDesktopDownloadUrl,
  resolveRiparianDesktopScheme,
  resolveRiparianInstallCommands,
  resolveRiparianManualUpdateDownloadUrl,
  RIPARIAN_CONFIG_STORAGE_KEY,
} from "./riparianConfig";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("riparianConfig", () => {
  it("defaults to clerk mode when no Riparian config is present", () => {
    expect(resolveRiparianConfig()).toEqual({
      authMode: "clerk",
      authBaseUrl: "",
      relayUrl: "https://relay.riparianai.dev",
    });
    expect(isRiparianOnPremMode()).toBe(false);
    expect(resolveRiparianDesktopScheme()).toBe("racode");
  });

  it("opens deep links in RA Code On-Prem from an On-Prem build", async () => {
    vi.stubGlobal("__T3CODE_BUILD_RIPARIAN_EDITION__", "onprem");
    vi.resetModules();
    const onPremBuild = await import("./riparianConfig");
    expect(onPremBuild.resolveRiparianDesktopScheme()).toBe("racode-onprem");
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
    expect(resolveRiparianDesktopScheme()).toBe("racode-onprem");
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

  it("falls back to Riparian install scripts and downloads without a configured host", () => {
    expect(resolveRiparianInstallCommands("t3 connect")).toEqual({
      unixInstall: "curl -fsSL https://app.riparianai.dev/releases/racode/install.sh | sh",
      windowsInstall: "irm https://app.riparianai.dev/releases/racode/install.ps1 | iex",
      command: "T3CODE_RELAY_URL=https://relay.riparianai.dev racode connect",
    });
    expect(resolveRiparianDesktopDownloadUrl()).toBe("https://app.riparianai.dev/");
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
      unixInstall: "curl -fsSL https://riparian.customer.internal/releases/racode/install.sh | sh",
      windowsInstall: "irm https://riparian.customer.internal/releases/racode/install.ps1 | iex",
      command: "racode serve",
    });
    expect(resolveRiparianDesktopDownloadUrl()).toBe("https://downloads.customer.internal/racode");
  });

  it("uses Riparian install URLs and custom relay URL in clerk cloud mode when configured", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.riparianai.dev");
    vi.stubEnv("VITE_RIPARIAN_INSTALL_BASE_URL", "https://app.riparianai.dev/");

    expect(resolveRiparianInstallCommands("t3 connect")).toEqual({
      unixInstall: "curl -fsSL https://app.riparianai.dev/releases/racode/install.sh | sh",
      windowsInstall: "irm https://app.riparianai.dev/releases/racode/install.ps1 | iex",
      command: "T3CODE_RELAY_URL=https://relay.riparianai.dev racode connect",
    });
    expect(resolveRiparianDesktopDownloadUrl()).toBe("https://app.riparianai.dev/");
  });

  it("locks the Cloud desktop app to Clerk whatever runtime config says", () => {
    vi.stubGlobal("window", {
      location: new URL("racode://app/"),
      desktopBridge: { riparianEdition: "cloud" },
      __RIPARIAN_CONFIG__: { authMode: "riparian", authBaseUrl: "https://riparian.example.com" },
    });
    expect(resolveRiparianConfig().authMode).toBe("clerk");
    expect(isRiparianOnPremMode()).toBe(false);
  });

  it("takes the On-Prem desktop app's server config as authoritative", () => {
    const store = new Map<string, string>([
      [
        RIPARIAN_CONFIG_STORAGE_KEY,
        JSON.stringify({ authMode: "clerk", authBaseUrl: "https://stale.example.com" }),
      ],
    ]);
    let serverConfig: { serverUrl: string | null; relayUrl: string | null } | null = {
      serverUrl: "https://riparian.corp.internal",
      relayUrl: "https://riparian.corp.internal:8091",
    };
    vi.stubEnv("VITE_RIPARIAN_AUTH_BASE_URL", "https://env.example.com");
    vi.stubGlobal("window", {
      location: new URL("racode-onprem://app/"),
      localStorage: { getItem: (key: string) => store.get(key) ?? null },
      desktopBridge: {
        riparianEdition: "onprem",
        getRiparianServerConfig: () => serverConfig,
      },
      __RIPARIAN_CONFIG__: { authMode: "clerk" },
    });
    expect(resolveRiparianConfig()).toEqual({
      authMode: "riparian",
      authBaseUrl: "https://riparian.corp.internal",
      relayUrl: "https://riparian.corp.internal:8091",
    });
    expect(isRiparianOnPremMode()).toBe(true);

    // Cleared on the desktop: stays cleared, never the stored or built-in server.
    serverConfig = { serverUrl: null, relayUrl: null };
    expect(resolveRiparianConfig()).toEqual({
      authMode: "riparian",
      authBaseUrl: "",
      relayUrl: "",
    });
    serverConfig = null;
    expect(resolveRiparianConfig().authBaseUrl).toBe("");
    expect(resolveCloudPublicConfig().clerkPublishableKey).toBeNull();
  });

  it("never inherits Cloud links or a Cloud relay in an unconfigured On-Prem container", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.riparianai.dev");
    vi.stubEnv("VITE_RIPARIAN_INSTALL_BASE_URL", "https://app.riparianai.dev");
    vi.stubGlobal("window", { __RIPARIAN_CONFIG__: { authMode: "riparian" } });
    expect(resolveCloudPublicConfig().relayUrl).toBeNull();
    expect(resolveRiparianInstallCommands("t3 connect")).toBeNull();
    expect(resolveRiparianDesktopDownloadUrl()).toBeUndefined();
  });

  it("gives an On-Prem racode connect command that signs in to Riparian and pairs over the LAN", () => {
    vi.stubGlobal("window", {
      location: new URL("http://192.168.1.50:8080/"),
      __RIPARIAN_CONFIG__: {
        authMode: "riparian",
        authBaseUrl: "http://192.168.1.50:8080/",
        relayUrl: "http://192.168.1.50:8091/",
      },
    });

    expect(resolveRiparianInstallCommands("t3 connect")?.command).toBe(
      "RIPARIAN_AUTH_MODE=riparian RIPARIAN_AUTH_BASE_URL=http://192.168.1.50:8080 " +
        "T3CODE_RELAY_URL=http://192.168.1.50:8091 T3CODE_SELF_HOSTED_RELAY=1 " +
        "T3CODE_CONNECT_ENDPOINT_URL=http://<this-machine-ip>:3773 racode up --connect --lan",
    );
  });
});

describe("resolveRiparianManualUpdateDownloadUrl", () => {
  const manualUrl = () => resolveRiparianManualUpdateDownloadUrl("latest");

  const bakedFeed = (url: string) =>
    vi.stubGlobal("__T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__", url);

  it("opens the site behind Cloud's baked update feed when no page is configured", () => {
    bakedFeed("https://app.riparian.ai/releases/t3code");
    expect(manualUrl()).toBe("https://app.riparian.ai/");
    bakedFeed("https://app.riparianai.dev/releases/t3code");
    expect(manualUrl()).toBe("https://app.riparianai.dev/");
    for (const unusable of [
      "",
      "not a url",
      "http://10.0.0.5/releases/t3code",
      "http://localhost:8080/releases/t3code",
      "https://localhost/releases/t3code",
      "https://127.0.0.1/releases/t3code",
      "https://[::1]/releases/t3code",
      "https://user:pass@app.riparian.ai/releases/t3code",
      "https://app.t3.codes/releases/t3code",
      "https://pingdotgg.com/releases/t3code",
    ]) {
      bakedFeed(unusable);
      expect(manualUrl(), unusable).toBe("https://app.riparianai.dev");
    }
  });

  it("opens Cloud's configured download page, then its install site, then its update feed", () => {
    bakedFeed("https://feed.example.com/releases/t3code");
    expect(manualUrl()).toBe("https://feed.example.com/");
    vi.stubEnv("VITE_RIPARIAN_INSTALL_BASE_URL", "https://app.riparian.ai/");
    expect(manualUrl()).toBe("https://app.riparian.ai/");
    vi.stubEnv("VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL", "https://downloads.example.com/racode");
    expect(manualUrl()).toBe("https://downloads.example.com/racode");
    for (const invalid of ["not a url", "http://downloads.example.com", "file:///tmp/a.dmg"]) {
      vi.stubEnv("VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL", invalid);
      expect(manualUrl(), invalid).toBe("https://app.riparian.ai/");
    }
  });

  it("opens only the On-Prem desktop app's configured server, whatever else is set", () => {
    bakedFeed("https://app.riparian.ai/releases/t3code");
    const stale = {
      authMode: "riparian",
      authBaseUrl: "https://stale.example.com",
      installBaseUrl: "https://stale.example.com",
      desktopDownloadUrl: "https://stale.example.com/racode",
    };
    vi.stubEnv("VITE_RIPARIAN_AUTH_BASE_URL", "https://env.example.com");
    vi.stubEnv("VITE_RIPARIAN_INSTALL_BASE_URL", "https://app.riparianai.dev");
    vi.stubEnv("VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL", "https://app.riparianai.dev/");
    const onPremDesktop = (getRiparianServerConfig?: () => unknown) =>
      vi.stubGlobal("window", {
        location: new URL("racode-onprem://app/"),
        localStorage: { getItem: () => JSON.stringify(stale) },
        desktopBridge: { riparianEdition: "onprem", getRiparianServerConfig },
        __RIPARIAN_CONFIG__: stale,
      });

    onPremDesktop(() => ({ serverUrl: "http://10.0.0.5:8080", relayUrl: null }));
    expect(manualUrl()).toBe("http://10.0.0.5:8080/");
    for (const unconfigured of [() => ({ serverUrl: null, relayUrl: null }), () => null]) {
      onPremDesktop(unconfigured);
      expect(manualUrl()).toBeNull();
    }
    onPremDesktop();
    expect(manualUrl()).toBeNull();
  });

  it("keeps On-Prem web on its own server and off build-time Cloud pages", () => {
    bakedFeed("https://app.riparian.ai/releases/t3code");
    vi.stubEnv("VITE_RIPARIAN_INSTALL_BASE_URL", "https://app.riparianai.dev");
    vi.stubEnv("VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL", "https://app.riparianai.dev/");
    const onPremWeb = (config: Record<string, string>) =>
      vi.stubGlobal("window", {
        location: new URL("https://riparian.example.com/"),
        __RIPARIAN_CONFIG__: { authMode: "riparian", ...config },
      });

    onPremWeb({ authBaseUrl: "https://riparian.example.com/" });
    expect(manualUrl()).toBe("https://riparian.example.com/");
    onPremWeb({
      authBaseUrl: "https://riparian.example.com",
      desktopDownloadUrl: "https://downloads.example.com/racode",
    });
    expect(manualUrl()).toBe("https://downloads.example.com/racode");
    onPremWeb({});
    expect(manualUrl()).toBeNull();
  });
});

describe("resolveProviderAuthReturnUrlOptions", () => {
  const onPremWeb = (href: string, authBaseUrl: string) =>
    vi.stubGlobal("window", {
      location: new URL(href),
      __RIPARIAN_CONFIG__: { authMode: "riparian", authBaseUrl },
    });
  const onPremOnly = (...allowedOrigins: string[]) => ({
    allowedOrigins,
    allowDefaultHostedOrigin: false,
  });

  it("trusts Cloud's hosted app only on HTTPS or loopback", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", " https://code.riparianai.dev ");
    expect(resolveProviderAuthReturnUrlOptions()).toEqual({
      allowedOrigins: ["https://code.riparianai.dev"],
      allowDefaultHostedOrigin: true,
    });
    for (const value of [
      "",
      "https://user:pass@code.riparianai.dev",
      "http://code.riparianai.dev",
      "http://10.0.0.5:8080",
    ]) {
      vi.stubEnv("VITE_HOSTED_APP_URL", value);
      expect(resolveProviderAuthReturnUrlOptions(), value).toEqual({
        allowedOrigins: [],
        allowDefaultHostedOrigin: true,
      });
    }
  });

  it("trusts only the configured On-Prem server and ignores the Cloud hosted app", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://code.riparianai.dev");
    for (const server of ["https://riparian.example.com", "http://10.0.0.5:8080"]) {
      onPremWeb(`${server}/`, `${server}/`);
      expect(resolveProviderAuthReturnUrlOptions()).toEqual(onPremOnly(server));
    }
  });

  it("uses the page's origin for same-origin On-Prem web", () => {
    onPremWeb("http://10.0.0.5:8080/settings/providers", "");
    expect(resolveProviderAuthReturnUrlOptions()).toEqual(onPremOnly("http://10.0.0.5:8080"));
    for (const href of ["https://app.t3.codes/", "http://riparian.example.com/"]) {
      onPremWeb(href, "");
      expect(resolveProviderAuthReturnUrlOptions(), href).toEqual(onPremOnly());
    }
  });

  it("fails closed on an invalid On-Prem server instead of using the page's origin", () => {
    for (const server of [
      "not a url",
      "http://riparian.example.com",
      "https://riparian.example.com/base",
      "https://app.t3.codes",
    ]) {
      onPremWeb("https://riparian.example.com/", server);
      expect(resolveProviderAuthReturnUrlOptions(), server).toEqual(onPremOnly());
    }
  });

  it("trusts nothing in an On-Prem desktop app with no server", () => {
    // The dev renderer loads from loopback HTTP, which would otherwise pass as a page origin.
    vi.stubGlobal("window", {
      location: new URL("http://localhost:5733/"),
      desktopBridge: { riparianEdition: "onprem", getRiparianServerConfig: () => null },
    });
    expect(resolveProviderAuthReturnUrlOptions()).toEqual(onPremOnly());
  });
});
