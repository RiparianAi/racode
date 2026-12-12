// Checks for riparian-t3code-release.yml, the public repository's only workflow that
// holds Stage signing keys and R2 credentials. Run with `node --test`; needs no install.
const NodeAssert = require("node:assert/strict");
const NodeChildProcess = require("node:child_process");
const NodeFS = require("node:fs");
const NodeOS = require("node:os");
const NodePath = require("node:path");
const NodeTest = require("node:test");

const WORKFLOWS = NodePath.join(__dirname, "..", "workflows");
const read = (name) => NodeFS.readFileSync(NodePath.join(WORKFLOWS, name), "utf8");
const workflow = read("riparian-t3code-release.yml");
const [header, body] = workflow.split(/^jobs:\n/m);

function jobsOf(text) {
  const found = {};
  for (const block of text.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}
const jobs = jobsOf(body);
const field = (block, key) => new RegExp(`^ {4}${key}: (.+)$`, "m").exec(block)?.[1];
const needsOf = (block) =>
  (/^ {4}needs:\s*\[([^\]]*)\]$/m.exec(block)?.[1] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
const steps = (block) => block.split(/^ {6}- /m).slice(1);
const runBlocks = (block) =>
  steps(block).flatMap((step) => {
    const match = /^ {8}run: (\|\n((?: {10}.*\n|\n)*)|.*)$/m.exec(step);
    return match ? [match[2] ?? match[1]] : [];
  });

/** Every job, direct or transitive, that `name` waits for. */
function ancestors(name, seen = new Set()) {
  for (const need of needsOf(jobs[name])) {
    if (!seen.has(need)) {
      seen.add(need);
      ancestors(need, seen);
    }
  }
  return seen;
}

const ENVIRONMENT_JOBS = {
  approve_stable_promotion: "stage-stable-approve",
  verify_stable_source: "stage-stable-publish",
  sign_desktop_manifests: "stage-desktop-signing",
  sign_checksums: "stage-release-signing",
  publish_nightly_r2: "stage-nightly-publish",
  publish_stable_r2: "stage-stable-publish",
};
const SECRETS = {
  DESKTOP_UPDATE_SIGNING_KEY_PEM: ["sign_desktop_manifests"],
  RELEASE_SIGNING_KEY: ["sign_checksums"],
  RELEASE_SIGNING_PASSWORD: ["sign_checksums"],
  STAGE_RELEASES_R2_ACCESS_KEY_ID: [
    "verify_stable_source",
    "publish_nightly_r2",
    "publish_stable_r2",
  ],
  STAGE_RELEASES_R2_SECRET_ACCESS_KEY: [
    "verify_stable_source",
    "publish_nightly_r2",
    "publish_stable_r2",
  ],
  STAGE_RELEASES_R2_ENDPOINT: ["verify_stable_source", "publish_nightly_r2", "publish_stable_r2"],
};
const WRITE_JOBS = ["record_stable_tag", "publish_onprem_release"];
const TRUSTED_PATHS = new Set(["scripts/riparian", "apps/desktop/keys", "apps/server/keys"]);
const PLATFORM_LEGS = {
  desktop_mac_arm64: "macos-latest",
  desktop_linux_x64: "ubuntu-24.04",
  desktop_linux_arm64: "ubuntu-24.04-arm",
  desktop_win_x64: "ubuntu-24.04",
};
const runsProjectCode = (block) =>
  /setup-ci-deps|setup-vp@|setup-node@|\b(?:vp|pnpm|npm|npx|yarn|bun) |node scripts\/(?!riparian\/)/.test(
    block,
  );

NodeTest.test(
  "runs only on pushes to main and manual dispatch, with a read-only default token",
  () => {
    NodeAssert.match(header, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:\n/m);
    NodeAssert.doesNotMatch(workflow, /pull_request|workflow_run|repository_dispatch|schedule:/);
    NodeAssert.match(
      header,
      /^permissions:\n {2}actions: read\n {2}contents: read\n {2}id-token: none\n\n/m,
    );
    NodeAssert.match(
      header,
      /^ {6}mode:\n(?: {8}.*\n)*? {8}options:\n {10}- promote-stable\n {10}- onprem-release\n/m,
    );
    NodeAssert.match(header, /^env:\n(?: {2}.*\n)*? {2}RIPARIAN_RELEASE: "1"$/m);
  },
);

NodeTest.test(
  "every job declares its permissions, and only the tag and On-Prem release jobs can write",
  () => {
    for (const [name, block] of Object.entries(jobs)) {
      NodeAssert.match(block, /^ {4}permissions:\n/m, `${name} declares permissions`);
      NodeAssert.doesNotMatch(
        block,
        /write-all|id-token: write|actions: write|packages: write/,
        name,
      );
      NodeAssert.equal(
        /contents: write/.test(block),
        WRITE_JOBS.includes(name),
        `${name} contents: write`,
      );
    }
    for (const name of WRITE_JOBS) {
      NodeAssert.doesNotMatch(
        jobs[name],
        /actions\/checkout@|secrets\./,
        `${name} runs no repository code`,
      );
      NodeAssert.ok(!runsProjectCode(jobs[name]), `${name} runs no project code`);
    }
  },
);

NodeTest.test(
  "each signing and publishing job runs in its own main-only environment, gated on repository, event and mode",
  () => {
    for (const [name, block] of Object.entries(jobs)) {
      NodeAssert.equal(field(block, "environment"), ENVIRONMENT_JOBS[name], `${name} environment`);
    }
    for (const name of Object.keys(ENVIRONMENT_JOBS)) {
      const condition = field(jobs[name], "if") ?? "";
      NodeAssert.match(condition, /github\.repository == 'RiparianAi\/racode'/, name);
      NodeAssert.match(condition, /github\.ref == 'refs\/heads\/main'/, name);
      NodeAssert.match(condition, /github\.event_name == '(push|workflow_dispatch)'/, name);
    }
    NodeAssert.match(
      field(jobs.publish_nightly_r2, "if"),
      /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && needs\.plan\.outputs\.mode == 'nightly'/,
    );
    NodeAssert.doesNotMatch(field(jobs.publish_nightly_r2, "if"), /workflow_dispatch/);
    for (const name of ["verify_stable_source", "publish_stable_r2", "record_stable_tag"]) {
      const condition = field(jobs[name], "if");
      NodeAssert.match(condition, /github\.event_name == 'workflow_dispatch'/, name);
      NodeAssert.match(condition, /inputs\.mode == 'promote-stable'/, name);
      NodeAssert.doesNotMatch(condition, /'push'/, name);
    }
    for (const name of ["sign_desktop_manifests", "sign_checksums"]) {
      NodeAssert.match(
        field(jobs[name], "if"),
        /\(github\.event_name == 'push' && needs\.plan\.outputs\.mode == 'nightly'\) \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.mode == 'promote-stable' && needs\.plan\.outputs\.mode == 'stable' && needs\.approve_stable_promotion\.result == 'success'\)/,
        name,
      );
    }
    for (const name of ["verify_stable_source", "publish_stable_r2"]) {
      NodeAssert.match(
        field(jobs[name], "if"),
        /needs\.approve_stable_promotion\.result == 'success'/,
        name,
      );
    }
    NodeAssert.match(field(jobs.publish_onprem_release, "if"), /inputs\.mode == 'onprem-release'/);
  },
);

NodeTest.test(
  "credentialed jobs check out only release tooling and public keys from the workflow's own main commit",
  () => {
    for (const name of Object.keys(ENVIRONMENT_JOBS)) {
      const block = jobs[name];
      NodeAssert.ok(!runsProjectCode(block), `${name} runs no project code`);
      for (const step of steps(block).filter((s) => /uses: actions\/checkout@/.test(s))) {
        NodeAssert.match(
          step,
          /^ {10}ref: \$\{\{ github\.sha \}\}$/m,
          `${name} checks out github.sha`,
        );
        NodeAssert.match(step, /^ {10}persist-credentials: false$/m, `${name} drops the token`);
        const paths =
          /sparse-checkout: \|\n((?: {12}.*\n)+)/.exec(step)?.[1].trim().split(/\s+/) ?? [];
        NodeAssert.ok(paths.length > 0, `${name} uses a sparse checkout`);
        for (const path of paths)
          NodeAssert.ok(TRUSTED_PATHS.has(path), `${name} checks out ${path}`);
      }
    }
    for (const name of ["assemble_and_verify"]) {
      const [tooling] = steps(jobs[name]).filter((s) => /uses: actions\/checkout@/.test(s));
      NodeAssert.match(tooling, /ref: \$\{\{ github\.sha \}\}/, `${name} runs main's tooling`);
    }
  },
);

NodeTest.test("validate_release_tooling checks out every file its tests read", () => {
  const [checkout] = steps(jobs.validate_release_tooling).filter((s) =>
    /uses: actions\/checkout@/.test(s),
  );
  const sparse = /sparse-checkout: \|\n((?: {12}.*\n)+)/.exec(checkout)[1].trim().split(/\s+/);
  const covered = (path) => sparse.some((entry) => path === entry || path.startsWith(`${entry}/`));
  const credentialsTest = NodeFS.readFileSync(
    NodePath.join(__dirname, "workflow-credentials.test.cjs"),
    "utf8",
  );
  NodeAssert.match(runBlocks(jobs.validate_release_tooling)[0], /workflow-credentials\.test\.cjs/);
  const read = [
    ...Array.from(credentialsTest.matchAll(/read\("\.\.\/([^"]+)"\)/g), (m) => m[1]),
    ...require("./set-release-version.cjs").RELEASE_PACKAGE_FILES,
  ];
  NodeAssert.ok(read.length > 2);
  for (const path of read) NodeAssert.ok(covered(path), `sparse checkout includes ${path}`);
});

NodeTest.test(
  "secrets reach only the job whose environment holds them, and never by inherit",
  () => {
    NodeAssert.doesNotMatch(workflow, /secrets: inherit/);
    for (const [name, block] of Object.entries(jobs)) {
      for (const [, secret] of block.matchAll(/secrets\.([A-Z0-9_]+)/g)) {
        NodeAssert.ok(SECRETS[secret]?.includes(name), `${name} reads ${secret}`);
      }
    }
    for (const [secret, holders] of Object.entries(SECRETS)) {
      for (const name of holders)
        NodeAssert.match(
          jobs[name],
          new RegExp(`secrets\\.${secret}\\b`),
          `${name} reads ${secret}`,
        );
    }
    for (const [name, block] of Object.entries(jobs)) {
      if (/github\.token|GITHUB_TOKEN/.test(block)) {
        NodeAssert.ok(
          ["plan", "record_stable_tag", "publish_onprem_release"].includes(name),
          `${name} uses the GitHub token`,
        );
      }
    }
  },
);

NodeTest.test(
  "called workflows get an environment's secrets only when declared and passed by name",
  () => {
    for (const [name, block] of Object.entries(jobs)) {
      const uses = /^ {4}uses: \.\/\.github\/workflows\/([\w.-]+)$/m.exec(block)?.[1];
      if (!uses) continue;
      const callee = read(uses);
      const [calleeHeader, calleeBody] = callee.split(/^jobs:\n/m);
      const declared = new Set(
        [
          ...(/^ {4}secrets:\n((?: {6}.*\n)+)/m.exec(calleeHeader)?.[1] ?? "").matchAll(
            /^ {6}([A-Z0-9_]+):$/gm,
          ),
        ].map((m) => m[1]),
      );
      const passed = /^ {4}secrets:\n((?: {6}.*\n)+)/m.exec(block)?.[1] ?? "";
      for (const [, secret, value] of passed.matchAll(/^ {6}([A-Z0-9_]+): (.*)$/gm)) {
        NodeAssert.ok(declared.has(secret), `${uses} declares ${secret}`);
        NodeAssert.equal(value, `\${{ secrets.${secret} }}`, `${name} passes ${secret} by name`);
      }
      for (const [calleeJob, calleeBlock] of Object.entries(jobsOf(calleeBody))) {
        if (!/^ {4}environment:/m.test(calleeBlock)) continue;
        for (const [, secret] of calleeBlock.matchAll(/secrets\.([A-Z0-9_]+)/g)) {
          NodeAssert.ok(declared.has(secret), `${uses}#${calleeJob} declares ${secret}`);
          NodeAssert.match(
            passed,
            new RegExp(`^ {6}${secret}: \\$\\{\\{ secrets\\.${secret} \\}\\}$`, "m"),
            `${name} passes ${secret}`,
          );
        }
      }
      // Stage builds aren't OS code signed: release-desktop.yml's signing secrets stay empty.
      NodeAssert.equal(passed, "", `${name} passes no secrets`);
      NodeAssert.doesNotMatch(calleeBody, /^ {4}environment:/m, `${uses} binds no environment`);
    }
  },
);

NodeTest.test(
  "approval comes before any build, signing or R2 access, and validation before everything",
  () => {
    NodeAssert.deepEqual(needsOf(jobs.approve_stable_promotion), ["plan"]);
    NodeAssert.ok(ancestors("plan").has("validate_release_tooling"));
    NodeAssert.deepEqual(needsOf(jobs.verify_stable_source), ["plan", "approve_stable_promotion"]);
    NodeAssert.ok(needsOf(jobs.build_bundle).includes("verify_stable_source"));
    NodeAssert.match(
      field(jobs.build_bundle, "if"),
      /needs\.plan\.outputs\.mode != 'stable' \|\| needs\.verify_stable_source\.result == 'success'/,
    );
    for (const name of Object.keys(ENVIRONMENT_JOBS).filter(
      (n) => n !== "approve_stable_promotion",
    )) {
      if (name === "verify_stable_source") continue;
      NodeAssert.ok(
        ancestors(name).has("assemble_and_verify"),
        `${name} waits for assemble_and_verify`,
      );
      NodeAssert.ok(ancestors(name).has("approve_stable_promotion"), `${name} waits for approval`);
    }
    for (const name of Object.keys(jobs)) {
      if (name !== "validate_release_tooling")
        NodeAssert.ok(ancestors(name).has("validate_release_tooling"), name);
    }
    NodeAssert.deepEqual(needsOf(jobs.record_stable_tag), ["plan", "publish_stable_r2"]);
    NodeAssert.deepEqual(needsOf(jobs.sign_checksums).slice(-1), ["sign_desktop_manifests"]);
  },
);

NodeTest.test("builds all four platforms on GitHub-hosted runners and requires every one", () => {
  NodeAssert.doesNotMatch(workflow, /blacksmith|self-hosted/);
  NodeAssert.doesNotMatch(workflow, /always\(\)/);
  for (const [name, runner] of Object.entries(PLATFORM_LEGS)) {
    NodeAssert.match(
      jobs[name],
      /^ {4}uses: \.\/\.github\/workflows\/release-desktop\.yml$/m,
      name,
    );
    NodeAssert.match(jobs[name], new RegExp(`^ {6}runner: ${runner}$`, "m"), name);
    NodeAssert.match(jobs[name], /^ {6}riparian_release: true$/m, name);
    NodeAssert.match(
      jobs[name],
      /^ {6}riparian_edition: \$\{\{ needs\.plan\.outputs\.edition \}\}$/m,
      name,
    );
    NodeAssert.match(jobs[name], /^ {6}cli_archive: true$/m, name);
  }
  NodeAssert.match(jobs.desktop_win_x64, /^ {6}verify_runner: windows-latest$/m);
  NodeAssert.ok(needsOf(jobs.desktop_win_x64).includes("desktop_linux_x64"));
  const assemble = jobs.assemble_and_verify;
  for (const name of Object.keys(PLATFORM_LEGS)) {
    NodeAssert.ok(needsOf(assemble).includes(name), name);
    NodeAssert.match(
      field(assemble, "if"),
      new RegExp(`needs\\.${name}\\.result == 'success'`),
      name,
    );
  }
  NodeAssert.doesNotMatch(assemble, /environment:|secrets\./);
});

NodeTest.test("dispatch inputs and job outputs reach shell steps only through env", () => {
  for (const [name, block] of Object.entries(jobs)) {
    for (const run of runBlocks(block)) {
      NodeAssert.doesNotMatch(run, /\$\{\{/, `${name} interpolates an expression into a shell`);
    }
  }
});

NodeTest.test("pins every action to a full commit SHA", () => {
  for (const [, ref] of workflow.matchAll(/^\s+(?:- )?uses: (\S+)/gm)) {
    if (ref.startsWith("./.github/")) continue;
    NodeAssert.match(ref, /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/, ref);
  }
});

NodeTest.test("the nightly pointer and On-Prem release keep their contracts", () => {
  NodeAssert.match(
    jobs.publish_nightly_r2,
    /name: nightly-pointer\n(?: {10}.*\n)*? {10}retention-days: 90/,
  );
  NodeAssert.match(jobs.publish_nightly_r2, /--channel nightly/);
  NodeAssert.match(jobs.publish_stable_r2, /--channel stable/);
  NodeAssert.match(jobs.record_stable_tag, /riparian-stage-v\$VERSION/);
  NodeAssert.match(jobs.plan, /'refs\/tags\/riparian-stage-v\*'/);
  NodeAssert.doesNotMatch(jobs.publish_onprem_release, /RELEASE_SIGNING|STAGE_RELEASES/);
});

NodeTest.test("a nightly isn't published below a stable tagged after it was planned", () => {
  const [publish] = runBlocks(jobs.publish_nightly_r2);
  const root = NodePath.join(__dirname, "..", "..");
  const run = (tags, tip = "a".repeat(40)) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nightly-publish-"));
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "bin"));
      NodeFS.mkdirSync(NodePath.join(dir, "scripts/riparian"), { recursive: true });
      NodeFS.copyFileSync(
        NodePath.join(root, "scripts/riparian/nightly-version.sh"),
        NodePath.join(dir, "scripts/riparian/nightly-version.sh"),
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "scripts/riparian/publish-stage-r2.sh"),
        'echo "$@" > published\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "bin/git"),
        `#!/usr/bin/env bash\nif [[ "$2" == --tags ]]; then printf 'x\\trefs/tags/%s\\n' ${tags.join(" ")}; else printf '${tip}\\trefs/heads/main\\n'; fi\n`,
        { mode: 0o755 },
      );
      const result = NodeChildProcess.spawnSync("bash", ["-c", publish], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${NodePath.join(dir, "bin")}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "RiparianAi/racode",
          GITHUB_SHA: "a".repeat(40),
          RUNNER_TEMP: dir,
          VERSION: "0.1.16-nightly.20261211.5",
        },
      });
      NodeAssert.equal(result.status, 0, result.stderr);
      return NodeFS.existsSync(NodePath.join(dir, "published"));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };
  NodeAssert.equal(run(["v0.1.15", "riparian-stage-v0.1.15", "v0.1.16-nightly.1"]), true);
  NodeAssert.equal(run(["v0.1.15", "riparian-stage-v0.1.16"]), false);
  NodeAssert.equal(run(["v0.2.0"]), false);
  NodeAssert.equal(run(["v0.1.15"], "b".repeat(40)), false);
});
