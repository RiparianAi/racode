import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_CLOUD_MODEL_MANIFEST_URL,
  pairingAppLinkScheme,
  resolveBuildModelManifestUrl,
  resolveModelManifestUrl,
  resolveProviderAuthReturnUrlOptions,
  resolveRiparianServerBaseUrl,
  resolveTelemetryIngestHost,
} from "./endpoints.ts";

const cloud = { buildEdition: "cloud", buildModelManifestUrl: "" } as const;
const onPrem = { buildEdition: "onprem", buildModelManifestUrl: "" } as const;
const UPSTREAM_MANIFEST =
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json";

describe("resolveModelManifestUrl", () => {
  it("defaults Cloud to the Riparian app, never upstream", () => {
    expect(resolveModelManifestUrl({}, cloud)).toBe(DEFAULT_CLOUD_MODEL_MANIFEST_URL);
    expect(DEFAULT_CLOUD_MODEL_MANIFEST_URL).toBe(
      "https://app.riparianai.dev/releases/t3code/models.json",
    );
  });

  it("uses a Stage URL baked at build time", () => {
    expect(
      resolveModelManifestUrl(
        {},
        {
          buildEdition: "cloud",
          buildModelManifestUrl: "https://stage.riparianai.dev/releases/t3code/models.json",
        },
      ),
    ).toBe("https://stage.riparianai.dev/releases/t3code/models.json");
  });

  it("derives the URL from the Riparian server before the baked one", () => {
    const options = {
      buildEdition: "cloud",
      buildModelManifestUrl: "https://stage.riparianai.dev/releases/t3code/models.json",
    };
    expect(
      resolveModelManifestUrl({ RIPARIAN_SERVER_URL: "https://riparian.example.com/" }, options),
    ).toBe("https://riparian.example.com/releases/t3code/models.json");
    expect(
      resolveModelManifestUrl(
        { RIPARIAN_AUTH_BASE_URL: "https://auth.example.com/base/" },
        options,
      ),
    ).toBe("https://auth.example.com/base/releases/t3code/models.json");
  });

  it("turns the fetch off on request", () => {
    for (const value of ["off", "none", "DISABLED"]) {
      expect(resolveModelManifestUrl({ T3CODE_MODEL_MANIFEST_URL: value }, cloud)).toBeNull();
    }
  });

  it("rejects upstream, credentialed and invalid overrides", () => {
    for (const value of [
      UPSTREAM_MANIFEST,
      "https://t3.codes/models.json",
      "https://cdn.t3.codes/models.json",
      "https://t3.codes./models.json",
      "https://raw.githubusercontent.com./pingdotgg/t3code/main/models.json",
      "https://raw.githubusercontent.com/%70ingdotgg/t3code/main/models.json",
      "https://user:pass@riparian.example.com/models.json",
      "ftp://riparian.example.com/models.json",
      "https://riparian.example.com/models.json?x=1",
      "not a url",
    ]) {
      expect(resolveModelManifestUrl({ T3CODE_MODEL_MANIFEST_URL: value }, cloud)).toBeNull();
    }
    expect(
      resolveModelManifestUrl(
        {},
        { buildEdition: "cloud", buildModelManifestUrl: UPSTREAM_MANIFEST },
      ),
    ).toBe(DEFAULT_CLOUD_MODEL_MANIFEST_URL);
  });

  it("keeps an allowed Cloud override", () => {
    expect(
      resolveModelManifestUrl(
        { T3CODE_MODEL_MANIFEST_URL: "https://mirror.example.com/models.json" },
        cloud,
      ),
    ).toBe("https://mirror.example.com/models.json");
  });

  it("confines On-Prem to its own Riparian server", () => {
    expect(resolveModelManifestUrl({}, onPrem)).toBeNull();
    expect(resolveModelManifestUrl({ RIPARIAN_SERVER_URL: "not a url" }, onPrem)).toBeNull();
    expect(
      resolveModelManifestUrl({ RIPARIAN_SERVER_URL: "https://riparian.corp.internal" }, onPrem),
    ).toBe("https://riparian.corp.internal/releases/t3code/models.json");
    expect(
      resolveModelManifestUrl(
        {
          RIPARIAN_SERVER_URL: "https://riparian.corp.internal",
          T3CODE_MODEL_MANIFEST_URL: "https://riparian.corp.internal/custom/models.json",
        },
        onPrem,
      ),
    ).toBe("https://riparian.corp.internal/custom/models.json");
    expect(
      resolveModelManifestUrl(
        {
          RIPARIAN_SERVER_URL: "https://riparian.corp.internal",
          T3CODE_MODEL_MANIFEST_URL: "https://mirror.example.com/models.json",
        },
        onPrem,
      ),
    ).toBeNull();
    expect(
      resolveModelManifestUrl(
        { T3CODE_MODEL_MANIFEST_URL: "https://riparian.corp.internal/models.json" },
        onPrem,
      ),
    ).toBeNull();
  });

  it("never lets a baked Cloud URL win in On-Prem", () => {
    expect(
      resolveModelManifestUrl(
        {},
        {
          buildEdition: "onprem",
          buildModelManifestUrl: "https://app.riparian.ai/releases/t3code/models.json",
        },
      ),
    ).toBeNull();
    expect(
      resolveModelManifestUrl(
        { T3CODE_SELF_HOSTED_RELAY: "1" },
        {
          buildEdition: "cloud",
          buildModelManifestUrl: "https://app.riparian.ai/releases/t3code/models.json",
        },
      ),
    ).toBeNull();
  });
});

describe("resolveRiparianServerBaseUrl", () => {
  it("prefers RIPARIAN_SERVER_URL and rejects invalid or upstream servers", () => {
    expect(
      resolveRiparianServerBaseUrl({
        RIPARIAN_SERVER_URL: "https://server.example.com",
        RIPARIAN_AUTH_BASE_URL: "https://auth.example.com",
      })?.origin,
    ).toBe("https://server.example.com");
    expect(resolveRiparianServerBaseUrl({ RIPARIAN_SERVER_URL: "https://t3.codes" })).toBeNull();
    expect(
      resolveRiparianServerBaseUrl({ RIPARIAN_SERVER_URL: "https://raw.githubusercontent.com" }),
    ).toBeNull();
    expect(
      resolveRiparianServerBaseUrl({ RIPARIAN_SERVER_URL: "https://a:b@server.example.com" }),
    ).toBeNull();
  });
});

describe("resolveBuildModelManifestUrl", () => {
  it("bakes the Riparian install URL for Cloud and Stage builds", () => {
    expect(resolveBuildModelManifestUrl({})).toBe(
      "https://app.riparianai.dev/releases/t3code/models.json",
    );
    expect(resolveBuildModelManifestUrl({ RIPARIAN_KEY_SET: "prod" })).toBe(
      "https://app.riparian.ai/releases/t3code/models.json",
    );
    expect(
      resolveBuildModelManifestUrl({
        VITE_RIPARIAN_INSTALL_BASE_URL: "https://stage.example.com/",
      }),
    ).toBe("https://stage.example.com/releases/t3code/models.json");
    expect(
      resolveBuildModelManifestUrl({
        T3CODE_MODEL_MANIFEST_URL: "https://mirror.example.com/models.json",
        VITE_RIPARIAN_INSTALL_BASE_URL: "https://stage.example.com",
      }),
    ).toBe("https://mirror.example.com/models.json");
    expect(resolveBuildModelManifestUrl({ T3CODE_MODEL_MANIFEST_URL: UPSTREAM_MANIFEST })).toBe("");
  });

  it("bakes nothing into On-Prem builds", () => {
    expect(
      resolveBuildModelManifestUrl({
        RIPARIAN_EDITION: "onprem",
        VITE_RIPARIAN_INSTALL_BASE_URL: "https://app.riparian.ai",
      }),
    ).toBe("");
  });
});

describe("resolveTelemetryIngestHost", () => {
  it("rejects blank, invalid, credentialed and upstream hosts", () => {
    for (const host of [
      "",
      "  ",
      "not a url",
      "https://ingest.t3.codes",
      "https://ingest.t3.codes.",
      "https://analytics.pingdotgg.com",
      "https://t3.chat",
      "https://t3.codes",
      "https://key:secret@telemetry.example.com",
    ]) {
      expect(resolveTelemetryIngestHost(host, {}, { buildEdition: "cloud" })).toBeNull();
    }
  });

  it("allows an explicitly configured Cloud host", () => {
    expect(
      resolveTelemetryIngestHost("https://telemetry.example.com/", {}, { buildEdition: "cloud" }),
    ).toBe("https://telemetry.example.com");
  });

  it("only allows the Riparian server's own origin in On-Prem", () => {
    const env = { RIPARIAN_SERVER_URL: "https://riparian.corp.internal" };
    expect(
      resolveTelemetryIngestHost("https://telemetry.example.com", env, { buildEdition: "onprem" }),
    ).toBeNull();
    expect(
      resolveTelemetryIngestHost(
        "https://riparian.corp.internal/ingest",
        {},
        {
          buildEdition: "onprem",
        },
      ),
    ).toBeNull();
    expect(
      resolveTelemetryIngestHost("https://riparian.corp.internal/ingest", env, {
        buildEdition: "onprem",
      }),
    ).toBe("https://riparian.corp.internal/ingest");
  });
});

describe("resolveProviderAuthReturnUrlOptions", () => {
  const stage = "https://code.riparianai.dev";
  const server = "https://riparian.example.com";

  it("trusts Cloud's runtime hosted app, then the built-in one", () => {
    const build = { ...cloud, buildHostedAppUrl: stage };
    expect(resolveProviderAuthReturnUrlOptions({}, build)).toEqual({
      allowedOrigins: [stage],
      allowDefaultHostedOrigin: true,
    });
    const origins = (T3CODE_HOSTED_APP_URL: string) =>
      resolveProviderAuthReturnUrlOptions({ T3CODE_HOSTED_APP_URL }, build).allowedOrigins;
    expect(origins("http://localhost:5173")).toEqual(["http://localhost:5173"]);
    for (const value of [
      "http://code.riparianai.dev",
      "http://10.0.0.5:8080",
      "https://user:pass@code.riparianai.dev",
    ]) {
      expect(origins(value), value).toEqual([]);
    }
  });

  it("trusts only On-Prem's own server, in order of precedence", () => {
    const build = { ...onPrem, buildHostedAppUrl: stage, buildAuthBaseUrl: server };
    for (const [env, origin] of [
      [{}, server],
      [{ RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080/" }, "http://10.0.0.5:8080"],
      [
        {
          RIPARIAN_SERVER_URL: "https://server.example.com",
          RIPARIAN_AUTH_BASE_URL: "https://auth.example.com",
          T3CODE_HOSTED_APP_URL: stage,
        },
        "https://server.example.com",
      ],
    ] as const) {
      expect(resolveProviderAuthReturnUrlOptions(env, build)).toEqual({
        allowedOrigins: [origin],
        allowDefaultHostedOrigin: false,
      });
    }
  });

  it("never trusts upstream's hosted app in On-Prem", () => {
    const upstream = "https://app.t3.codes";
    for (const env of [
      { RIPARIAN_SERVER_URL: upstream },
      { RIPARIAN_AUTH_BASE_URL: upstream },
      { T3CODE_HOSTED_APP_URL: upstream },
    ]) {
      expect(resolveProviderAuthReturnUrlOptions(env, onPrem)).toEqual({
        allowedOrigins: [],
        allowDefaultHostedOrigin: false,
      });
    }
  });
});

describe("pairingAppLinkScheme", () => {
  it("opens pairing links in the desktop app of the server's edition", () => {
    expect(pairingAppLinkScheme({}, cloud)).toBe("racode");
    expect(pairingAppLinkScheme({}, onPrem)).toBe("racode-onprem");
    expect(pairingAppLinkScheme({ RIPARIAN_AUTH_MODE: "riparian" }, cloud)).toBe("racode-onprem");
  });
});
