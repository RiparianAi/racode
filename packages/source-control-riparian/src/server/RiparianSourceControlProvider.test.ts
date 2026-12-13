import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { RIPARIAN_KIND } from "../shared/definition.ts";
import * as RiparianSourceControlProvider from "./RiparianSourceControlProvider.ts";
import {
  fail,
  MIXED_HOSTS,
  ok,
  ON_PREM_POLICY,
  raHarness,
  repo,
  type RaResponder,
} from "./testing.ts";

const VERSION = { stdout: "ra version 1.4.0\n" };

const probe = (input: Parameters<typeof raHarness>[0]) => {
  const harness = raHarness(input);
  return Effect.gen(function* () {
    const discovery = yield* RiparianSourceControlProvider.makeDiscovery;
    return { item: yield* discovery.probe("/w"), discovery, runs: harness.runs };
  }).pipe(harness.provide);
};

const withVersion =
  (respond: RaResponder): RaResponder =>
  (args) =>
    args[0] === "version" ? VERSION : respond(args);

describe("Riparian discovery", () => {
  it.effect("is signed in with the verified tenant, probing only the chosen server", () =>
    Effect.gen(function* () {
      const { item, runs } = yield* probe({
        hosts: MIXED_HOSTS,
        policy: ON_PREM_POLICY,
        respond: withVersion(() => ok([repo("api", "https://git.corp.example/corp/api.git")])),
      });
      assert.strictEqual(item.status, "available");
      assert.strictEqual(item.auth.status, "authenticated");
      assert.deepStrictEqual(item.auth.account, Option.some("corp"));
      assert.deepStrictEqual(item.auth.host, Option.some("git.corp.example"));
      assert.isFalse(runs.some((run) => run.args.some((arg) => arg.includes("riparian.ai"))));
      assert.isFalse(runs.some((run) => run.args.includes("auth")));
    }),
  );

  it.effect("names the install page of the On-Prem server when ra is missing", () =>
    Effect.gen(function* () {
      const { item, runs } = yield* probe({
        hosts: MIXED_HOSTS,
        policy: ON_PREM_POLICY,
        onPath: false,
        respond: () => ok([]),
      });
      assert.strictEqual(item.status, "missing");
      assert.include(item.installHint, "https://git.corp.example/releases/cli/");
      assert.strictEqual(runs.length, 0);
    }),
  );

  it.effect("asks for a sign-in with the scopes RA Code needs when ra holds no login", () =>
    Effect.gen(function* () {
      const { item, runs } = yield* probe({
        hosts: { hosts: {} },
        respond: withVersion(() => ok([])),
      });
      assert.strictEqual(item.auth.status, "unauthenticated");
      assert.include(
        Option.getOrElse(item.auth.detail, () => ""),
        "actions:read,repo:write",
      );
      assert.strictEqual(runs.length, 1);
    }),
  );

  it.effect("warns about a session token without sending it anywhere", () =>
    Effect.gen(function* () {
      const { item, runs } = yield* probe({
        hosts: {
          active_host: "app.riparian.ai",
          hosts: { "app.riparian.ai": { url: "https://app.riparian.ai", token: "rip_ses_x" } },
        },
        respond: withVersion(() => ok([])),
      });
      assert.strictEqual(item.auth.status, "unauthenticated");
      assert.include(
        Option.getOrElse(item.auth.detail, () => ""),
        "session token",
      );
      assert.strictEqual(runs.length, 1);
    }),
  );

  it.effect("reads a missing repo:read scope as signed out and an outage as unknown", () =>
    Effect.gen(function* () {
      const forbidden = yield* probe({
        hosts: MIXED_HOSTS,
        respond: withVersion(() => fail("error: HTTP 403: forbidden")),
      });
      assert.strictEqual(forbidden.item.auth.status, "unauthenticated");
      assert.include(
        Option.getOrElse(forbidden.item.auth.detail, () => ""),
        "repo:read",
      );
      const rejected = yield* probe({
        hosts: MIXED_HOSTS,
        respond: withVersion(() => fail("error: HTTP 401: unauthorized")),
      });
      assert.strictEqual(rejected.item.auth.status, "unauthenticated");
      const down = yield* probe({
        hosts: MIXED_HOSTS,
        respond: withVersion(() => fail("error: HTTP 502: bad gateway")),
      });
      assert.strictEqual(down.item.auth.status, "unknown");
      const old = yield* probe({
        hosts: MIXED_HOSTS,
        respond: withVersion(() => fail('ra: unknown command "repo"', 2)),
      });
      assert.include(
        Option.getOrElse(old.item.auth.detail, () => ""),
        "ra update",
      );
    }),
  );

  it.effect("claims an On-Prem remote only for the configured server ra holds a token for", () =>
    Effect.gen(function* () {
      const { discovery } = yield* probe({
        hosts: MIXED_HOSTS,
        policy: ON_PREM_POLICY,
        respond: withVersion(() => ok([])),
      });
      assert.strictEqual(discovery.type, "managed-cli");
      if (discovery.type !== "managed-cli") return;
      const harness = raHarness({
        hosts: MIXED_HOSTS,
        policy: ON_PREM_POLICY,
        respond: () => ok([]),
      });
      const refine = (remoteUrl: string) =>
        discovery.refineUnknownRemote({
          cwd: "/w",
          context: {
            provider: { kind: RIPARIAN_KIND, name: "x", baseUrl: "" },
            remoteName: "origin",
            remoteUrl,
          },
        });
      const results = yield* Effect.all([
        refine("https://git.corp.example/corp/api.git"),
        refine("https://app.riparian.ai/acme/web.git"),
        refine("https://other.example/corp/api.git"),
      ]).pipe(harness.provide);
      assert.deepStrictEqual(results, [
        { kind: RIPARIAN_KIND, name: "RiparianAi", baseUrl: "https://git.corp.example" },
        null,
        null,
      ]);
    }),
  );
});

describe("Riparian source control provider", () => {
  const provider = (respond: RaResponder, hosts: unknown = MIXED_HOSTS) => {
    const harness = raHarness({ hosts, respond });
    return {
      harness,
      run: <A, E>(
        f: (p: Effect.Success<typeof RiparianSourceControlProvider.make>) => Effect.Effect<A, E>,
      ) => Effect.flatMap(RiparianSourceControlProvider.make, f).pipe(harness.provide),
    };
  };
  const LIST = () =>
    ok([
      repo("web", "https://app.riparian.ai/acme/web.git", { description: "Site" }),
      repo("API", "https://app.riparian.ai/acme/API.git", { default_branch: "trunk" }),
    ]);

  it.effect("lists repositories with HTTPS clone URLs for both transports", () => {
    const { run } = provider(LIST);
    return run((p) => p.listRepositories!({ cwd: "/w" })).pipe(
      Effect.map((repositories) =>
        assert.deepStrictEqual(repositories[0], {
          nameWithOwner: "acme/web",
          name: "web",
          url: "https://app.riparian.ai/acme/web.git",
          sshUrl: "https://app.riparian.ai/acme/web.git",
          description: "Site",
          defaultBranch: "main",
        }),
      ),
    );
  });

  it.effect("looks a repository up by name, tenant/name or clone URL", () => {
    const { run } = provider(LIST);
    return run((p) =>
      Effect.all([
        p.getRepositoryCloneUrls({ cwd: "/w", repository: "web" }),
        p.getRepositoryCloneUrls({ cwd: "/w", repository: "acme/api" }),
        p.getRepositoryCloneUrls({ cwd: "/w", repository: "https://app.riparian.ai/acme/web.git" }),
        Effect.flip(p.getRepositoryCloneUrls({ cwd: "/w", repository: "other/web" })),
        Effect.flip(
          p.getRepositoryCloneUrls({ cwd: "/w", repository: "https://evil.example/acme/web.git" }),
        ),
      ]),
    ).pipe(
      Effect.map(([byName, byOwner, byUrl, foreignTenant, foreignHost]) => {
        assert.strictEqual(byName.url, "https://app.riparian.ai/acme/web.git");
        assert.strictEqual(byOwner.nameWithOwner, "acme/API");
        assert.strictEqual(byUrl.nameWithOwner, "acme/web");
        assert.strictEqual(foreignTenant.reason, "not-found");
        assert.strictEqual(foreignHost.reason, "not-found");
      }),
    );
  });

  it.effect("looks a repository up in an underscore tenant", () => {
    const { run } = provider(
      () => ok([repo("pcb", "https://app.riparian.ai/board_team/pcb.git")]),
      {
        active_host: "app.riparian.ai",
        hosts: {
          "app.riparian.ai": {
            url: "https://app.riparian.ai",
            tenant: "board_team",
            token: "rip_pat_x",
          },
        },
      },
    );
    return run((p) =>
      Effect.all([
        p.getRepositoryCloneUrls({ cwd: "/w", repository: "board_team/pcb" }),
        p.getRepositoryCloneUrls({
          cwd: "/w",
          repository: "https://app.riparian.ai/board_team/pcb.git",
        }),
      ]),
    ).pipe(
      Effect.map(([byOwner, byUrl]) => {
        assert.strictEqual(byOwner.url, "https://app.riparian.ai/board_team/pcb.git");
        assert.strictEqual(byUrl.nameWithOwner, "board_team/pcb");
      }),
    );
  });

  it.effect("creates a private repository in the verified tenant only", () => {
    const { run, harness } = provider((args) =>
      args.includes("create")
        ? ok(repo("new-repo", "https://app.riparian.ai/acme/new-repo.git"))
        : ok([]),
    );
    return run((p) =>
      Effect.all([
        p.createRepository({ cwd: "/w", repository: "acme/new-repo", visibility: "private" }),
        Effect.flip(
          p.createRepository({ cwd: "/w", repository: "other/new-repo", visibility: "private" }),
        ),
        Effect.flip(p.createRepository({ cwd: "/w", repository: "x", visibility: "public" })),
      ]),
    ).pipe(
      Effect.map(([created, wrongTenant, isPublic]) => {
        assert.deepStrictEqual(created, {
          nameWithOwner: "acme/new-repo",
          url: "https://app.riparian.ai/acme/new-repo.git",
          sshUrl: "https://app.riparian.ai/acme/new-repo.git",
        });
        assert.strictEqual(wrongTenant.reason, "invalid");
        assert.strictEqual(isPublic.reason, "invalid");
        const creates = harness.runs.filter((r) => r.args.includes("create"));
        assert.strictEqual(creates.length, 1);
        assert.deepStrictEqual(creates[0]?.args.slice(-4), [
          "repo",
          "create",
          "new-repo",
          "--empty",
        ]);
      }),
    );
  });

  it.effect(
    "reads the default branch from the remote's repository and has no pull requests",
    () => {
      const { run } = provider(LIST);
      return run((p) =>
        Effect.all([
          p.getDefaultBranch({
            cwd: "/w",
            context: {
              provider: {
                kind: RIPARIAN_KIND,
                name: "RiparianAi",
                baseUrl: "https://app.riparian.ai",
              },
              remoteName: "origin",
              remoteUrl: "https://app.riparian.ai/acme/API.git",
            },
          }),
          p.listChangeRequests({ cwd: "/w", headSelector: "main", state: "open" }),
          Effect.flip(p.getChangeRequest({ cwd: "/w", reference: "1" })),
        ]),
      ).pipe(
        Effect.map(([branch, changeRequests, unsupported]) => {
          assert.strictEqual(branch, "trunk");
          assert.deepStrictEqual(changeRequests, []);
          assert.strictEqual(unsupported.provider, RIPARIAN_KIND);
        }),
      );
    },
  );
});
