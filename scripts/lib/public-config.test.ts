// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_JWT_TEMPLATE=template_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_local\nT3CODE_CLERK_JWT_TEMPLATE=template_local\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nT3CODE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).T3CODE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          T3CODE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      T3CODE_RELAY_URL: "https://ci.example.test",
      VITE_T3CODE_RELAY_URL: "https://ci.example.test",
    });
  });

  it("resolves the hosted app URL from either key with the same precedence", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_HOSTED_APP_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "VITE_HOSTED_APP_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot })).toMatchObject({
      T3CODE_HOSTED_APP_URL: "https://local.example.test",
      VITE_HOSTED_APP_URL: "https://local.example.test",
    });
    expect(
      loadRepoEnv({ baseEnv: { T3CODE_HOSTED_APP_URL: "https://ci.example.test" }, repoRoot }),
    ).toMatchObject({
      T3CODE_HOSTED_APP_URL: "https://ci.example.test",
      VITE_HOSTED_APP_URL: "https://ci.example.test",
    });
  });

  it.each([
    [undefined, "riparianai.dev"],
    ["stage", "riparianai.dev"],
    ["prod", "riparian.ai"],
  ])("keeps Cloud endpoints with their signing environment %s", (keySet, domain) => {
    const env = loadRepoEnv({
      baseEnv: { RIPARIAN_KEY_SET: keySet },
      repoRoot: makeTemporaryDirectory(),
    });
    expect(env).toMatchObject({
      T3CODE_HOSTED_APP_URL: `https://code.${domain}`,
      VITE_HOSTED_APP_URL: `https://code.${domain}`,
      T3CODE_RELAY_URL: `https://relay.${domain}`,
      VITE_T3CODE_RELAY_URL: `https://relay.${domain}`,
    });
    expect(env.T3CODE_TELEMETRY_HOST).toBeUndefined();
  });

  it("rejects the old upstream Connect configuration", () => {
    for (const baseEnv of [
      { T3CODE_RELAY_URL: "https://relay.t3.codes" },
      { VITE_HOSTED_APP_URL: "https://nightly.app.t3.codes" },
    ]) {
      expect(() => loadRepoEnv({ baseEnv, repoRoot: makeTemporaryDirectory() })).toThrow(
        /non-upstream/,
      );
    }
  });

  it("names the Cloud edition and keeps Cloud values by default", () => {
    const repoRoot = makeTemporaryDirectory();
    const env = loadRepoEnv({ baseEnv: CLOUD_BASE_ENV, repoRoot });
    expect(env).toMatchObject({
      RIPARIAN_EDITION: "cloud",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      VITE_HOSTED_APP_URL: "https://app.example.test",
      VITE_RELAY_OTLP_TRACES_URL: "https://traces.example.test",
    });
    expect(loadRepoEnv({ baseEnv: CLOUD_BASE_ENV, repoRoot, edition: "cloud" })).toEqual(env);
  });

  it("drops every Clerk and Cloud value from an On-Prem build", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "VITE_CLERK_PUBLISHABLE_KEY=pk_local\nRIPARIAN_AUTH_BASE_URL=https://riparian.example.test\n",
    );
    for (const env of [
      loadRepoEnv({ baseEnv: CLOUD_BASE_ENV, repoRoot, edition: "onprem" }),
      loadRepoEnv({ baseEnv: { ...CLOUD_BASE_ENV, RIPARIAN_EDITION: "onprem" }, repoRoot }),
    ]) {
      expect(env).toMatchObject({
        RIPARIAN_EDITION: "onprem",
        RIPARIAN_AUTH_MODE: "riparian",
        VITE_RIPARIAN_AUTH_MODE: "riparian",
        RIPARIAN_AUTH_BASE_URL: "https://riparian.example.test",
        T3CODE_SELF_HOSTED_RELAY: "1",
      });
      const leaked = Object.keys(env).filter((name) =>
        /CLERK|HOSTED_APP_URL|RELAY_URL|RELAY_OTLP|RELAY_CLIENT_OTLP/u.test(name),
      );
      expect(leaked).toEqual([]);
    }
  });

  it("refuses an unknown edition", () => {
    expect(() =>
      loadRepoEnv({
        baseEnv: { RIPARIAN_EDITION: "enterprise" },
        repoRoot: makeTemporaryDirectory(),
      }),
    ).toThrow(/Unknown RA Code edition/u);
  });
});

const CLOUD_BASE_ENV = {
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_ci",
  T3CODE_CLERK_JWT_TEMPLATE: "template_ci",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
  T3CODE_RELAY_URL: "https://relay.example.test",
  VITE_HOSTED_APP_URL: "https://app.example.test",
  T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://traces.example.test",
  T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "trace-token",
};

describe("loadRepoEnv for the On-Prem edition", () => {
  it("drops Clerk and the Cloud relay so the build can't fall back to them", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nT3CODE_RELAY_URL=https://stage-relay.example.test\n",
    );
    const env = loadRepoEnv({
      baseEnv: { RIPARIAN_AUTH_MODE: "riparian", VITE_CLERK_PUBLISHABLE_KEY: "pk_ci" },
      repoRoot,
    });
    expect(env.RIPARIAN_AUTH_MODE).toBe("riparian");
    expect(env.T3CODE_SELF_HOSTED_RELAY).toBe("1");
    for (const key of [
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      "VITE_CLERK_PUBLISHABLE_KEY",
      "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      "T3CODE_RELAY_URL",
      "VITE_T3CODE_RELAY_URL",
    ]) {
      expect(env[key]).toBeUndefined();
    }
  });

  it("treats RIPARIAN_EDITION=onprem as the On-Prem edition", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "T3CODE_CLERK_PUBLISHABLE_KEY=pk_root\nT3CODE_RELAY_URL=https://stage-relay.example.test\n",
    );
    const env = loadRepoEnv({ baseEnv: { RIPARIAN_EDITION: "onprem" }, repoRoot });
    expect(env.RIPARIAN_AUTH_MODE).toBe("riparian");
    expect(env.T3CODE_SELF_HOSTED_RELAY).toBe("1");
    expect(env.T3CODE_CLERK_PUBLISHABLE_KEY).toBeUndefined();
    expect(env.T3CODE_RELAY_URL).toBeUndefined();
  });

  it("keeps a configured Riparian server URL", () => {
    const env = loadRepoEnv({
      baseEnv: {
        RIPARIAN_AUTH_MODE: "riparian",
        RIPARIAN_AUTH_BASE_URL: "https://riparian.example.test",
      },
      repoRoot: makeTemporaryDirectory(),
    });
    expect(env.RIPARIAN_AUTH_BASE_URL).toBe("https://riparian.example.test");
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
