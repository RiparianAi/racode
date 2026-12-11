import { describe, expect, it } from "vite-plus/test";

import {
  classifyToken,
  gitCredentialHosts,
  installHint,
  isLoopbackHost,
  normalizeHostUrl,
  parseRaConfig,
  raConfigPath,
  redactSecrets,
  resolveRiparianHost,
  signInHint,
  transportAllowed,
  type RaConfig,
} from "./RiparianConfig.ts";

const CLOUD = { onPrem: false, serverBaseUrl: null };
const ON_PREM = { onPrem: true, serverBaseUrl: "https://git.corp.example" };

const config = (raw: unknown): RaConfig => parseRaConfig(JSON.stringify(raw))!;

/** `ra` signed in to Cloud (active) and to an On-Prem server, as a mixed laptop would be. */
const MIXED = config({
  active_host: "app.riparian.ai",
  hosts: {
    "app.riparian.ai": { url: "https://app.riparian.ai", tenant: "acme", token: "rip_pat_cloud" },
    "git.corp.example": { url: "https://git.corp.example", tenant: "", token: "rip_pat_onprem" },
  },
});

describe("raConfigPath", () => {
  it("follows Go's os.UserConfigDir, with RA_CONFIG_DIR first", () => {
    expect(raConfigPath({ RA_CONFIG_DIR: "/tmp/ra" }, "linux", "/home/a")).toBe(
      "/tmp/ra/hosts.json",
    );
    expect(raConfigPath({}, "darwin", "/Users/a")).toBe(
      "/Users/a/Library/Application Support/ra/hosts.json",
    );
    expect(raConfigPath({}, "linux", "/home/a")).toBe("/home/a/.config/ra/hosts.json");
    expect(raConfigPath({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/a")).toBe(
      "/xdg/ra/hosts.json",
    );
    // Go rejects a relative XDG_CONFIG_HOME and ra falls back to ~/.config.
    expect(raConfigPath({ XDG_CONFIG_HOME: "rel" }, "linux", "/home/a")).toBe(
      "/home/a/.config/ra/hosts.json",
    );
    expect(
      raConfigPath({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32", "C:\\Users\\a"),
    ).toBe("C:\\Users\\a\\AppData\\Roaming\\ra\\hosts.json");
  });
});

describe("host URLs and transport", () => {
  it("normalizes like NormalizeHostURL and refuses credentials or queries", () => {
    expect(normalizeHostUrl("APP.riparian.ai")).toEqual({
      baseUrl: "https://app.riparian.ai",
      key: "app.riparian.ai",
    });
    expect(normalizeHostUrl("localhost:8080")).toEqual({
      baseUrl: "http://localhost:8080",
      key: "localhost:8080",
    });
    expect(normalizeHostUrl("https://user:pw@app.riparian.ai")).toBeNull();
    expect(normalizeHostUrl("https://app.riparian.ai/?x=1")).toBeNull();
    expect(normalizeHostUrl("")).toBeNull();
  });

  it("allows plain HTTP only on this machine or when ra was told to", () => {
    expect(isLoopbackHost("127.0.0.5:80")).toBe(true);
    expect(isLoopbackHost("[::1]:8080")).toBe(true);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
    expect(transportAllowed("https://git.corp.example", false, {})).toBe(true);
    expect(transportAllowed("http://localhost:8080", false, {})).toBe(true);
    expect(transportAllowed("http://git.corp.example", false, {})).toBe(false);
    expect(transportAllowed("http://git.corp.example", true, {})).toBe(true);
    expect(transportAllowed("http://git.corp.example", false, { RA_ALLOW_HTTP: "1" })).toBe(true);
    expect(transportAllowed("ftp://git.corp.example", true, {})).toBe(false);
  });
});

describe("tokens", () => {
  it("tells API tokens from session tokens (ADR-0061)", () => {
    expect(classifyToken("rip_pat_abc")).toBe("api");
    expect(classifyToken("rip_run_abc")).toBe("api");
    expect(classifyToken("rip_ses_abc")).toBe("session");
    expect(classifyToken("eyJhbGciOi")).toBe("other");
    expect(classifyToken(" ")).toBe("none");
  });

  it("redacts tokens, URL userinfo and authorization values", () => {
    const text = redactSecrets(
      "HTTP 401 for https://x:rip_pat_SECRET123@app.riparian.ai/a.git with Bearer abcdefghijklmnop and rip_run_ZZZ",
    );
    expect(text).not.toContain("SECRET123");
    expect(text).not.toContain("abcdefghijklmnop");
    expect(text).not.toContain("ZZZ");
    expect(text).toContain("https://app.riparian.ai/a.git");
  });
});

describe("resolveRiparianHost", () => {
  it("On-Prem picks only the configured server from a mixed login, never Cloud", () => {
    const resolved = resolveRiparianHost(MIXED, { RA_HOST: "https://app.riparian.ai" }, ON_PREM);
    expect(resolved).toMatchObject({
      status: "ok",
      host: { baseUrl: "https://git.corp.example", token: "rip_pat_onprem", tenant: "" },
    });
  });

  it("On-Prem never applies RA_TOKEN set for another host", () => {
    const resolved = resolveRiparianHost(
      MIXED,
      { RA_HOST: "https://app.riparian.ai", RA_TOKEN: "rip_pat_env", RA_TENANT: "other" },
      ON_PREM,
    );
    expect(resolved.status === "ok" && resolved.host).toMatchObject({
      token: "rip_pat_onprem",
      envApplies: false,
    });
  });

  it("On-Prem without a server URL resolves nothing", () => {
    expect(resolveRiparianHost(MIXED, {}, { onPrem: true, serverBaseUrl: null })).toEqual({
      status: "no-server",
      reason: "on-prem-without-server-url",
    });
  });

  it("On-Prem with no login for its server suggests signing in to it", () => {
    expect(resolveRiparianHost(config({ hosts: {} }), {}, ON_PREM)).toEqual({
      status: "unconfigured",
      suggestedHost: "https://git.corp.example",
    });
  });

  it("Cloud follows RA_HOST, then the configured server, then ra's active host", () => {
    expect(resolveRiparianHost(MIXED, {}, CLOUD)).toMatchObject({
      status: "ok",
      host: { baseUrl: "https://app.riparian.ai", tenant: "acme", envApplies: true },
    });
    expect(
      resolveRiparianHost(MIXED, { RA_HOST: "git.corp.example", RA_TOKEN: "rip_run_env" }, CLOUD),
    ).toMatchObject({
      status: "ok",
      host: { baseUrl: "https://git.corp.example", token: "rip_run_env", envApplies: true },
    });
    expect(
      resolveRiparianHost(MIXED, {}, { onPrem: false, serverBaseUrl: "https://git.corp.example" }),
    ).toMatchObject({ status: "ok", host: { baseUrl: "https://git.corp.example" } });
  });

  it("refuses a saved plain-HTTP server that is not on this machine", () => {
    const insecure = config({
      active_host: "git.lan",
      hosts: { "git.lan": { url: "http://git.lan", token: "rip_pat_x" } },
    });
    expect(resolveRiparianHost(insecure, {}, CLOUD)).toEqual({
      status: "insecure",
      baseUrl: "http://git.lan",
    });
  });
});

describe("gitCredentialHosts", () => {
  it("answers only for API-token logins the edition may reach", () => {
    const withSession = config({
      active_host: "app.riparian.ai",
      hosts: {
        "app.riparian.ai": { url: "https://app.riparian.ai", token: "rip_ses_x" },
        "git.corp.example": { url: "https://git.corp.example", token: "rip_pat_onprem" },
        "other.example": { url: "https://other.example", token: "rip_run_other" },
      },
    });
    expect(gitCredentialHosts(withSession, {}, CLOUD).map((host) => host.baseUrl)).toEqual([
      "https://git.corp.example",
      "https://other.example",
    ]);
    expect(gitCredentialHosts(withSession, {}, ON_PREM).map((host) => host.baseUrl)).toEqual([
      "https://git.corp.example",
    ]);
  });
});

describe("hints", () => {
  it("On-Prem hints name only its own server and the scopes RA Code needs", () => {
    expect(installHint(ON_PREM)).toContain("https://git.corp.example/releases/cli/");
    expect(installHint(ON_PREM)).not.toContain("riparian.ai");
    expect(signInHint(ON_PREM, null)).toContain("--host https://git.corp.example");
    expect(signInHint(ON_PREM, null)).toContain("actions:read,repo:write");
    expect(installHint(CLOUD)).toContain("app.riparian.ai");
  });
});
