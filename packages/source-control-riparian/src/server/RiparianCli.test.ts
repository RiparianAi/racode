import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as RiparianCli from "./RiparianCli.ts";
import {
  CLOUD_POLICY,
  fail,
  MIXED_HOSTS,
  ok,
  ON_PREM_POLICY,
  raHarness,
  repo,
  type RecordedRun,
} from "./testing.ts";

const FRESH_LOGIN = {
  active_host: "app.riparianai.dev",
  hosts: {
    "app.riparianai.dev": { url: "https://app.riparianai.dev", tenant: "", token: "rip_pat_x" },
  },
};

const assertNoSecrets = (runs: ReadonlyArray<RecordedRun>) => {
  for (const run of runs) {
    assert.isFalse(run.args.some((arg) => arg.startsWith("rip_") || arg.startsWith("--token")));
  }
};

describe("RiparianCli", () => {
  it.effect("lists one On-Prem server's repositories without touching Cloud", () => {
    const harness = raHarness({
      hosts: MIXED_HOSTS,
      policy: ON_PREM_POLICY,
      env: { RA_HOST: "https://app.riparian.ai", RA_TOKEN: "rip_pat_ENVSECRET" },
      respond: () => ok([repo("api", "https://git.corp.example/corp/api.git")]),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const { host, repositories } = yield* cli.listRepositories({ cwd: "/work", limit: 1 });
      assert.strictEqual(host.baseUrl, "https://git.corp.example");
      assert.deepStrictEqual(repositories, [
        {
          name: "api",
          tenant: "corp",
          nameWithOwner: "corp/api",
          cloneUrl: "https://git.corp.example/corp/api.git",
          defaultBranch: "main",
          description: null,
        },
      ]);
      assert.deepStrictEqual(
        harness.runs.map((run) => run.args),
        [["--host", "https://git.corp.example", "--json", "repo", "list", "--limit", "1"]],
      );
      // RA_TOKEN was set for Cloud, so it never reaches the On-Prem server.
      assert.deepStrictEqual(harness.runs[0]?.env, { RA_HOST: "", RA_TOKEN: "", RA_TENANT: "" });
      assert.isFalse(harness.runs.some((run) => run.args.join(" ").includes("riparian.ai")));
      assertNoSecrets(harness.runs);
    }).pipe(harness.provide);
  });

  it.effect("reads the tenant from a fresh login's clone URL, then `ra workspace`", () => {
    const harness = raHarness({
      hosts: FRESH_LOGIN,
      respond: (args) =>
        args.includes("workspace")
          ? ok({ slug: "acme", name: "Acme" })
          : ok([repo("web", "https://app.riparianai.dev/acme/web.git")]),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const listed = yield* cli.listRepositories({ cwd: "/work" });
      assert.strictEqual(listed.repositories[0]?.nameWithOwner, "acme/web");
      assert.isFalse(harness.runs.some((run) => run.args.includes("workspace")));
      // An empty tenant list, as a new tenant has, falls back to the workspace's slug.
      const tenant = yield* cli.resolveTenant({ cwd: "/work", host: listed.host });
      assert.strictEqual(tenant, "acme");
    }).pipe(harness.provide);
  });

  it.effect(
    "takes the workspace slug from the actions overview a scoped token falls back to",
    () => {
      const harness = raHarness({
        hosts: FRESH_LOGIN,
        respond: (args) =>
          args.includes("workspace") ? ok({ tenant_slug: "beta", runs: [] }) : ok([]),
      });
      return Effect.gen(function* () {
        const cli = yield* RiparianCli.RiparianCli;
        const resolution = yield* cli.resolveHost;
        assert.strictEqual(resolution.status, "ok");
        if (resolution.status !== "ok") return;
        assert.strictEqual(yield* cli.resolveTenant({ cwd: "/w", host: resolution.host }), "beta");
      }).pipe(harness.provide);
    },
  );

  it.effect("rebuilds an empty or foreign clone URL on the server's own origin", () => {
    const harness = raHarness({
      hosts: MIXED_HOSTS,
      respond: () =>
        ok([
          repo("one", ""),
          repo("two", "https://evil.example/acme/two.git"),
          repo("three", "https://x:y@app.riparian.ai/acme/three.git"),
        ]),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const { repositories } = yield* cli.listRepositories({ cwd: "/w" });
      assert.deepStrictEqual(
        repositories.map((entry) => entry.cloneUrl),
        [
          "https://app.riparian.ai/acme/one.git",
          "https://app.riparian.ai/acme/two.git",
          "https://app.riparian.ai/acme/three.git",
        ],
      );
    }).pipe(harness.provide);
  });

  it.effect("tells a rejected token, a missing scope, an old ra, and an outage apart", () => {
    const cases = [
      [fail("error: HTTP 401: unauthorized"), "unauthenticated"],
      [fail("error: HTTP 403: forbidden: requires repo:read"), "forbidden"],
      [fail('ra: unknown command "repo"\nRun `ra --help` for usage.', 2), "outdated-tool"],
      [fail("error: HTTP 503: unavailable"), "unreachable"],
      [
        fail('error: Get "https://app.riparian.ai/api/v1/repos": dial tcp: no such host'),
        "unreachable",
      ],
    ] as const;
    return Effect.forEach(cases, ([answer, reason]) => {
      const harness = raHarness({ hosts: MIXED_HOSTS, respond: () => answer });
      return Effect.gen(function* () {
        const cli = yield* RiparianCli.RiparianCli;
        const error = yield* Effect.flip(cli.listRepositories({ cwd: "/w" }));
        assert.strictEqual(error.reason, reason);
        assert.isDefined(error.userFacingDetail);
      }).pipe(harness.provide);
    });
  });

  it.effect("names repo:write when a create is refused, and never echoes a token", () => {
    const harness = raHarness({
      hosts: MIXED_HOSTS,
      respond: () => fail("error: HTTP 403: token rip_pat_CLOUDSECRET lacks repo:write"),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const error = yield* Effect.flip(cli.createRepository({ cwd: "/w", name: "new-repo" }));
      assert.strictEqual(error.reason, "forbidden");
      assert.include(error.userFacingDetail ?? "", "repo:write");
      assert.notInclude(error.detail, "CLOUDSECRET");
      assert.deepStrictEqual(harness.runs[0]?.args.slice(-3), ["repo", "create", "new-repo"]);
      assertNoSecrets(harness.runs);
    }).pipe(harness.provide);
  });

  it.effect("adds --empty to ra repo create only when asked", () => {
    const harness = raHarness({
      hosts: MIXED_HOSTS,
      respond: (args) => ok(repo(args.includes("published") ? "published" : "seeded", "")),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      yield* cli.createRepository({ cwd: "/w", name: "seeded" });
      yield* cli.createRepository({ cwd: "/w", name: "published", empty: true });
      const creates = harness.runs.filter((run) => run.args.includes("create"));
      assert.deepStrictEqual(creates[0]?.args.slice(-3), ["repo", "create", "seeded"]);
      assert.deepStrictEqual(creates[1]?.args.slice(-4), [
        "repo",
        "create",
        "published",
        "--empty",
      ]);
    }).pipe(harness.provide);
  });

  it.effect("tells an ra too old for --empty to update", () => {
    const harness = raHarness({
      hosts: MIXED_HOSTS,
      respond: () =>
        fail(
          "flag provided but not defined: -empty\nUsage of ra repo create:\n  -json\n    \tOutput JSON\nerror: flag provided but not defined: -empty",
        ),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const error = yield* Effect.flip(
        cli.createRepository({ cwd: "/w", name: "published", empty: true }),
      );
      assert.strictEqual(error.reason, "outdated-tool");
      assert.include(error.userFacingDetail ?? "", "ra update");
    }).pipe(harness.provide);
  });

  it.effect("refuses an invalid repository name before running ra", () => {
    const harness = raHarness({ hosts: MIXED_HOSTS, respond: () => ok({}) });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const error = yield* Effect.flip(cli.createRepository({ cwd: "/w", name: "--token=x" }));
      assert.strictEqual(error.reason, "invalid-input");
      assert.strictEqual(harness.runs.length, 0);
    }).pipe(harness.provide);
  });

  it.effect("needs a server before it runs anything On-Prem", () => {
    const harness = raHarness({
      hosts: MIXED_HOSTS,
      policy: { onPrem: true, serverBaseUrl: null },
      respond: () => ok([]),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const error = yield* Effect.flip(cli.listRepositories({ cwd: "/w" }));
      assert.strictEqual(error.reason, "unconfigured");
      assert.strictEqual(harness.runs.length, 0);
    }).pipe(harness.provide);
  });

  it.effect("reads an underscore tenant from a clone URL and from `ra workspace`", () => {
    const harness = raHarness({
      hosts: FRESH_LOGIN,
      respond: (args) =>
        args.includes("workspace")
          ? ok({ slug: "board__team", name: "Board" })
          : ok([repo("pcb", "https://app.riparianai.dev/board_team/pcb.git")]),
    });
    return Effect.gen(function* () {
      const cli = yield* RiparianCli.RiparianCli;
      const listed = yield* cli.listRepositories({ cwd: "/work" });
      assert.strictEqual(listed.repositories[0]?.nameWithOwner, "board_team/pcb");
      const tenant = yield* cli.resolveTenant({ cwd: "/work", host: listed.host });
      assert.strictEqual(tenant, "board__team");
    }).pipe(harness.provide);
  });

  it("accepts exactly the tenant slugs Riparian does", () => {
    for (const good of ["a", "0", "board_team", "board__team", "a--b", "a-b_c", "a".repeat(63)]) {
      assert.isTrue(RiparianCli.isTenantSlug(good), good);
    }
    for (const bad of [
      "",
      "_a",
      "a_",
      "-a",
      "a-",
      "a___b",
      "a_-b",
      "a-_b",
      "a.b",
      "Acme",
      "a".repeat(64),
    ]) {
      assert.isFalse(RiparianCli.isTenantSlug(bad), bad);
    }
  });

  it("parses Riparian clone URLs strictly", () => {
    assert.deepStrictEqual(RiparianCli.parseCloneUrl("https://APP.riparian.ai/Acme/web.git"), {
      origin: "https://app.riparian.ai",
      tenant: "acme",
      name: "web",
    });
    for (const bad of [
      "https://u:p@app.riparian.ai/acme/web.git",
      "https://app.riparian.ai/acme/web.git?x=1",
      "https://app.riparian.ai/a/b/c.git",
      "ssh://app.riparian.ai/acme/web.git",
    ]) {
      assert.isNull(RiparianCli.parseCloneUrl(bad), bad);
    }
    assert.strictEqual(CLOUD_POLICY.onPrem, false);
  });
});
