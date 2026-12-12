// Run with: node --test scripts/riparian/resolve-stable-promotion.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  compareStable,
  resolvePromotion,
  stableVersionFor,
  validateInputs,
  validatePointer,
  WORKFLOW_PATH,
} from "./resolve-stable-promotion.mjs";

const REPO = "RiparianAi/racode";
const sha = (char) => char.repeat(40);

function pointer(version, commit, overrides = {}) {
  return {
    schema: 1,
    app: "t3code",
    version,
    prefix: `t3code/nightly/builds/${version}/`,
    sha256sums_sha256: "a".repeat(64),
    commit,
    published_at: "2026-12-12T03:04:05Z",
    ...overrides,
  };
}

function run(id, headSha, overrides = {}) {
  return {
    id,
    head_sha: headSha,
    path: WORKFLOW_PATH,
    event: "push",
    head_branch: "main",
    conclusion: "success",
    repository: { full_name: REPO },
    head_repository: { full_name: REPO },
    ...overrides,
  };
}

/** A fake GitHub API: runs newest first, each with an optional pointer artifact. */
function fakeGitHub({ runs, pointers = {}, compare = "ahead", stableTags = [], expired = [] }) {
  const calls = [];
  return {
    calls,
    async get(path) {
      calls.push(path);
      let match;
      if (
        (match = /\/actions\/workflows\/riparian-t3code-release\.yml\/runs\?.*&page=(\d+)$/u.exec(
          path,
        ))
      ) {
        const page = Number(match[1]);
        return { workflow_runs: runs.slice((page - 1) * 100, page * 100) };
      }
      if ((match = /\/actions\/runs\/(\d+)\/artifacts\?name=nightly-pointer/u.exec(path))) {
        const id = Number(match[1]);
        if (!(id in pointers)) return { artifacts: [] };
        return {
          artifacts: [
            {
              id: id * 10,
              name: "nightly-pointer",
              expired: expired.includes(id),
              workflow_run: { id },
            },
          ],
        };
      }
      if (/\/compare\//u.test(path)) return { status: compare };
      if (/\/git\/matching-refs\/tags\/riparian-stage-v$/u.test(path)) {
        return stableTags.map((tag) => ({ ref: `refs/tags/${tag}` }));
      }
      throw new Error(`unexpected ${path}`);
    },
    async readPointer(artifact) {
      return structuredClone(pointers[artifact.workflow_run.id]);
    },
  };
}

const resolve = (github, inputs = {}) => resolvePromotion({ github, repository: REPO, inputs });

NodeTest.test(
  "promotes the newest push run with a valid pointer, skipping superseded or skipped runs",
  async () => {
    const github = fakeGitHub({
      runs: [run(5, sha("e")), run(4, sha("d")), run(3, sha("c"))],
      pointers: {
        4: pointer("0.1.16-nightly.20261212.4", sha("d")),
        3: pointer("0.1.16-nightly.20261212.3", sha("c")),
      },
    });
    NodeAssert.deepEqual(await resolve(github), {
      nightly_version: "0.1.16-nightly.20261212.4",
      commit: sha("d"),
      stable_version: "0.1.16",
      sha256sums_sha256: "a".repeat(64),
      pinned: "false",
    });
    NodeAssert.ok(github.calls.some((path) => path.includes(`/compare/${sha("d")}...main`)));
  },
);

NodeTest.test(
  "ignores runs that aren't successful pushes to main of this workflow in this repository",
  async () => {
    const bad = [
      run(9, sha("9"), { event: "workflow_dispatch" }),
      run(8, sha("8"), { head_branch: "feature" }),
      run(7, sha("7"), { conclusion: "failure" }),
      run(6, sha("6"), { path: ".github/workflows/release.yml" }),
      run(5, sha("5"), { repository: { full_name: "pingdotgg/t3code" } }),
      run(4, sha("4"), { head_repository: { full_name: "someone/racode" } }),
    ];
    const pointers = Object.fromEntries(
      bad.map((r) => [r.id, pointer(`0.1.16-nightly.20261212.${r.id}`, r.head_sha)]),
    );
    const github = fakeGitHub({
      runs: [...bad, run(2, sha("2"))],
      pointers: { ...pointers, 2: pointer("0.1.16-nightly.20261212.2", sha("2")) },
    });
    NodeAssert.equal((await resolve(github)).nightly_version, "0.1.16-nightly.20261212.2");
  },
);

NodeTest.test(
  "skips pointers that don't match their run or the schema-1 seven-field contract",
  async () => {
    const github = fakeGitHub({
      runs: [
        run(6, sha("f")),
        run(5, sha("e")),
        run(4, sha("d")),
        run(3, sha("c")),
        run(2, sha("b")),
      ],
      pointers: {
        6: pointer("0.1.16-nightly.20261212.6", sha("0")),
        5: { ...pointer("0.1.16-nightly.20261212.5", sha("e")), extra: true },
        4: pointer("0.1.16-nightly.20261212.4", sha("d"), {
          prefix: "t3code/nightly/builds/other/",
        }),
        3: pointer("0.1.16-nightly.20261212.3", sha("c"), { app: "cli" }),
        2: pointer("0.1.16-nightly.20261212.2", sha("b")),
      },
      expired: [],
    });
    NodeAssert.equal((await resolve(github)).nightly_version, "0.1.16-nightly.20261212.2");
  },
);

NodeTest.test("skips expired pointer artifacts", async () => {
  const github = fakeGitHub({
    runs: [run(3, sha("c")), run(2, sha("b"))],
    pointers: {
      3: pointer("0.1.16-nightly.20261212.3", sha("c")),
      2: pointer("0.1.16-nightly.20261212.2", sha("b")),
    },
    expired: [3],
  });
  NodeAssert.equal((await resolve(github)).nightly_version, "0.1.16-nightly.20261212.2");
});

NodeTest.test(
  "promotes an explicitly named nightly, and checks a given commit against its pointer",
  async () => {
    const runs = [run(4, sha("d")), run(3, sha("c"))];
    const pointers = {
      4: pointer("0.1.16-nightly.20261212.4", sha("d")),
      3: pointer("0.1.16-nightly.20261212.3", sha("c")),
    };
    const pinned = await resolve(fakeGitHub({ runs, pointers }), {
      nightlyVersion: "0.1.16-nightly.20261212.3",
    });
    NodeAssert.equal(pinned.commit, sha("c"));
    NodeAssert.equal(pinned.pinned, "true");
    await NodeAssert.rejects(
      resolve(fakeGitHub({ runs, pointers }), {
        nightlyVersion: "0.1.16-nightly.20261212.3",
        commit: sha("d"),
      }),
      /was built from c+, not d+/,
    );
    await NodeAssert.rejects(
      resolve(fakeGitHub({ runs, pointers }), { nightlyVersion: "0.1.16-nightly.20261212.9" }),
      /pass commit too/,
    );
  },
);

NodeTest.test(
  "falls back to nightly_version and commit when the pointer artifact expired",
  async () => {
    const result = await resolve(fakeGitHub({ runs: [run(3, sha("c"))], pointers: {} }), {
      nightlyVersion: "0.1.16-nightly.20261101.1",
      commit: sha("a"),
    });
    NodeAssert.deepEqual(result, {
      nightly_version: "0.1.16-nightly.20261101.1",
      commit: sha("a"),
      stable_version: "0.1.16",
      sha256sums_sha256: "",
      pinned: "true",
    });
  },
);

NodeTest.test("refuses a commit that isn't on main", async () => {
  for (const status of ["behind", "diverged"]) {
    const github = fakeGitHub({
      runs: [run(3, sha("c"))],
      pointers: { 3: pointer("0.1.16-nightly.20261212.3", sha("c")) },
      compare: status,
    });
    await NodeAssert.rejects(resolve(github), /isn't on main/);
  }
});

NodeTest.test("refuses when no run has published a nightly yet", async () => {
  await NodeAssert.rejects(
    resolve(fakeGitHub({ runs: [] })),
    /No successful push run on main has a nightly-pointer artifact yet/,
  );
});

NodeTest.test("rejects malformed dispatch inputs before calling GitHub", async () => {
  const cases = [
    [{ nightlyVersion: "0.1.16" }, /isn't X.Y.Z-nightly/],
    [{ nightlyVersion: "0.1.16-nightly.20261212.3; rm -rf /" }, /isn't X.Y.Z-nightly/],
    [{ nightlyVersion: "0.1.16-nightly.20261212.03" }, /isn't X.Y.Z-nightly/],
    [{ commit: sha("a") }, /commit needs nightly_version/],
    [{ nightlyVersion: "0.1.16-nightly.20261212.3", commit: "abc" }, /full 40-character/],
    [{ nightlyVersion: "0.1.16-nightly.20261212.3", commit: sha("A") }, /full 40-character/],
    [{ version: "v0.2.0" }, /isn't X.Y.Z/],
    [{ version: "0.2.0-rc.1" }, /isn't X.Y.Z/],
  ];
  for (const [inputs, error] of cases) {
    const github = fakeGitHub({ runs: [] });
    await NodeAssert.rejects(resolve(github, inputs), error, JSON.stringify(inputs));
    NodeAssert.equal(github.calls.length, 0);
  }
  NodeAssert.deepEqual(validateInputs({}), { nightlyVersion: "", commit: "", version: "" });
});

NodeTest.test(
  "derives a stable version at least the nightly's own and above every promoted one",
  async () => {
    NodeAssert.equal(
      stableVersionFor("0.1.17-nightly.20261213.5", "", ["riparian-stage-v0.1.16"]),
      "0.1.17",
    );
    NodeAssert.equal(
      stableVersionFor("0.1.17-nightly.20261213.5", "0.2.0", ["riparian-stage-v0.1.16"]),
      "0.2.0",
    );
    NodeAssert.throws(
      () => stableVersionFor("0.1.17-nightly.20261213.5", "0.1.16", []),
      /below 0.1.17/,
    );
    NodeAssert.throws(
      () => stableVersionFor("0.1.17-nightly.20261213.5", "", ["riparian-stage-v0.1.17"]),
      /already promoted/,
    );
    NodeAssert.throws(
      () => stableVersionFor("0.1.17-nightly.20261213.5", "0.1.18", ["riparian-stage-v0.2.0"]),
      /already promoted/,
    );
    const github = fakeGitHub({
      runs: [run(3, sha("c"))],
      pointers: { 3: pointer("0.1.17-nightly.20261213.3", sha("c")) },
      stableTags: ["riparian-stage-v0.1.16", "riparian-stage-vbad"],
    });
    NodeAssert.equal((await resolve(github, { version: "0.1.20" })).stable_version, "0.1.20");
  },
);

NodeTest.test("compares stable versions numerically", () => {
  NodeAssert.equal(compareStable("0.10.0", "0.9.9"), 1);
  NodeAssert.equal(compareStable("1.0.0", "1.0.0"), 0);
  NodeAssert.equal(compareStable("0.1.99", "0.1.100"), -1);
});

NodeTest.test("validates the pointer's exact fields", () => {
  const good = pointer("0.1.16-nightly.20261212.3", sha("c"));
  NodeAssert.doesNotThrow(() => validatePointer(good));
  for (const bad of [
    { ...good, schema: 2 },
    { ...good, sha256sums_sha256: "A".repeat(64) },
    { ...good, published_at: "yesterday" },
    { ...good, version: "0.1.16" },
    (({ commit: _commit, ...rest }) => rest)(good),
  ]) {
    NodeAssert.throws(() => validatePointer(bad));
  }
});
