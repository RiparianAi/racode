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

const calledWorkflows = () =>
  Object.entries(jobs).flatMap(([name, block]) => {
    const uses = /^ {4}uses: \.\/\.github\/workflows\/([\w.-]+)$/m.exec(block)?.[1];
    return uses ? [{ name, block, uses, callee: read(uses) }] : [];
  });

NodeTest.test("secrets are never inherited or looked up dynamically", () => {
  const dynamic = /secrets: inherit|secrets\[|toJSON\(\s*secrets\s*\)/;
  NodeAssert.doesNotMatch(workflow, dynamic);
  for (const { uses, callee } of calledWorkflows()) NodeAssert.doesNotMatch(callee, dynamic, uses);
});

NodeTest.test(
  "called workflows get an environment's secrets only when declared and passed by name",
  () => {
    const called = calledWorkflows();
    NodeAssert.ok(called.length > 0);
    for (const { name, block, uses, callee } of called) {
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
        // A called job reads only the secrets its caller passes, so every one is declared.
        for (const [, secret] of calleeBlock.matchAll(/secrets\.([A-Za-z0-9_]+)/g)) {
          if (secret === "GITHUB_TOKEN") continue;
          NodeAssert.ok(declared.has(secret), `${uses}#${calleeJob} declares ${secret}`);
        }
        if (!/^ {4}environment:/m.test(calleeBlock)) continue;
        for (const [, secret] of calleeBlock.matchAll(/secrets\.([A-Za-z0-9_]+)/g)) {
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

const ROOT = NodePath.join(__dirname, "..", "..");
const outputsOf = (file) =>
  Object.fromEntries(
    NodeFS.readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );

NodeTest.test("key_set is an onprem-release input that reaches the bundle and every leg", () => {
  NodeAssert.match(
    header,
    /^ {6}key_set:\n {8}description: >-\n(?: {10}.*\n)+ {8}required: false\n {8}default: ""\n/m,
  );
  NodeAssert.doesNotMatch(
    /^ {6}key_set:\n((?: {8}.*\n| {10}.*\n)+)/m.exec(header)[1],
    /type: choice/,
  );
  NodeAssert.match(jobs.plan, /^ {6}key_set: \$\{\{ steps\.plan\.outputs\.key_set \}\}$/m);
  NodeAssert.equal(stepEnvOf(stepNamed(jobs.plan, "Plan")).INPUT_KEY_SET, "${{ inputs.key_set }}");
  NodeAssert.equal(
    jobEnvOf(jobs.build_bundle).RIPARIAN_KEY_SET,
    "${{ needs.plan.outputs.key_set }}",
  );
  NodeAssert.doesNotMatch(body, /riparian_key_set: stage|RIPARIAN_KEY_SET: stage/);
  const [checkout] = steps(jobs.plan).filter((s) => /uses: actions\/checkout@/.test(s));
  for (const path of ["scripts/riparian", "apps/desktop/keys", "apps/server/keys"]) {
    NodeAssert.match(checkout, new RegExp(`^ {12}${path}$`, "m"), `plan checks out ${path}`);
  }
});

NodeTest.test("plan defaults On-Prem to the prod keys and refuses them while they're empty", () => {
  const [plan] = runBlocks(jobs.plan).filter((run) => /out mode/.test(run));
  const stageUpdate = NodeFS.readFileSync(
    NodePath.join(ROOT, "apps/desktop/keys/stage.pub"),
    "utf8",
  );
  const stageRelease = NodeFS.readFileSync(
    NodePath.join(ROOT, "apps/server/keys/stage.pub"),
    "utf8",
  );
  const empty = "# no key yet\n";
  const run = ({
    mode = "onprem-release",
    keySet = "",
    version = "0.1.16",
    tag = "v0.1.16-onprem.1",
    update = empty,
    release = empty,
    draftOnly = "false",
  }) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "riparian-plan-"));
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "scripts/riparian"), { recursive: true });
      for (const file of ["check-release-key.sh", "sign-update-manifests.mjs"]) {
        NodeFS.copyFileSync(
          NodePath.join(ROOT, "scripts/riparian", file),
          NodePath.join(dir, "scripts/riparian", file),
        );
      }
      NodeFS.mkdirSync(NodePath.join(dir, "apps/desktop/keys"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(dir, "apps/server/keys"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "apps/desktop/keys/prod.pub"), update);
      NodeFS.writeFileSync(NodePath.join(dir, "apps/server/keys/prod.pub"), release);
      const output = NodePath.join(dir, "output");
      NodeFS.writeFileSync(output, "");
      const result = NodeChildProcess.spawnSync("bash", ["-c", plan], {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          TMPDIR: dir,
          GITHUB_OUTPUT: output,
          GITHUB_SHA: "a".repeat(40),
          EVENT: "workflow_dispatch",
          MODE: mode,
          INPUT_VERSION: version,
          INPUT_TAG: tag,
          INPUT_KEY_SET: keySet,
          INPUT_DRAFT_ONLY: draftOnly,
          INPUT_NIGHTLY_VERSION: "",
          INPUT_COMMIT: "",
          STABLE_VERSION: "0.1.16",
          PROMOTED_COMMIT: "b".repeat(40),
        },
      });
      if (result.status !== 0) NodeAssert.match(result.stdout, /^::error::/m);
      return { status: result.status, outputs: outputsOf(output) };
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };
  const fails = (options, label) => NodeAssert.equal(run(options).status, 1, `refuses ${label}`);
  const keySetOf = (options) => {
    const { status, outputs } = run(options);
    NodeAssert.equal(status, 0);
    return outputs.key_set;
  };

  fails({}, "prod by default while both prod.pub files are empty");
  fails({ keySet: "prod", update: stageUpdate }, "prod without a release key");
  fails({ keySet: "prod", release: stageRelease }, "prod without an update key");
  fails(
    { keySet: "prod", update: "bm90IGEga2V5\n", release: stageRelease },
    "a malformed update key",
  );
  NodeAssert.equal(keySetOf({ update: stageUpdate, release: stageRelease }), "prod");
  NodeAssert.equal(keySetOf({ keySet: "stage" }), "stage");
  for (const keySet of ["Prod", "dev", " stage"])
    fails({ keySet }, `key_set ${JSON.stringify(keySet)}`);
  NodeAssert.equal(keySetOf({ keySet: "stage", tag: "v0.1.16" }), "stage");
  fails({ keySet: "stage", tag: "v0.1.17-onprem.1" }, "a tag for another version");
  fails({ keySet: "stage", tag: "v0.1.160" }, "a tag that only starts with the version");
  fails({ mode: "promote-stable", keySet: "stage", tag: "" }, "key_set on promote-stable");
  NodeAssert.equal(keySetOf({ mode: "promote-stable", tag: "" }), "stage");

  NodeAssert.equal(run({ keySet: "stage" }).outputs.draft_only, "false");
  NodeAssert.equal(run({ keySet: "stage", draftOnly: "" }).outputs.draft_only, "false");
  NodeAssert.equal(run({ keySet: "stage", draftOnly: "true" }).outputs.draft_only, "true");
  fails({ keySet: "stage", draftOnly: "yes" }, "draft_only that isn't a boolean");
  fails({ mode: "promote-stable", tag: "", draftOnly: "true" }, "draft_only on promote-stable");
});

NodeTest.test(
  "draft_only is an onprem-release input that keeps the release a short-lived draft",
  () => {
    NodeAssert.match(
      header,
      /^ {6}draft_only:\n {8}description: >-\n(?: {10}.*\n)+ {8}required: false\n {8}type: boolean\n {8}default: false\n/m,
    );
    NodeAssert.match(jobs.plan, /^ {6}draft_only: \$\{\{ steps\.plan\.outputs\.draft_only \}\}$/m);
    NodeAssert.equal(
      stepEnvOf(stepNamed(jobs.plan, "Plan")).INPUT_DRAFT_ONLY,
      "${{ inputs.draft_only }}",
    );
    NodeAssert.equal(
      stepEnvOf(stepNamed(jobs.publish_onprem_release, "Publish GitHub Release")).DRAFT_ONLY,
      "${{ needs.plan.outputs.draft_only }}",
    );
    NodeAssert.match(
      jobs.assemble_and_verify,
      /name: release-unsigned\n(?: {10}.*\n)*? {10}retention-days: \$\{\{ needs\.plan\.outputs\.draft_only == 'true' && 1 \|\| 7 \}\}\n/,
    );
  },
);

NodeTest.test(
  "publish_onprem_release never changes a published release and labels non-prod builds",
  () => {
    const [, publish] = runBlocks(jobs.publish_onprem_release);
    NodeAssert.match(publish, /gh release create/);
    const run = ({
      keySet,
      tag = "v0.1.16-onprem.1",
      release = "none",
      tagSha = "",
      tagLookupError = "Not Found (HTTP 404)",
      draftOnly = "false",
    }) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onprem-publish-"));
      try {
        NodeFS.mkdirSync(NodePath.join(dir, "bin"));
        NodeFS.mkdirSync(NodePath.join(dir, "release-assets"));
        NodeFS.writeFileSync(NodePath.join(dir, "release-assets/SHA256SUMS"), "x\n");
        NodeFS.writeFileSync(
          NodePath.join(dir, "bin/gh"),
          `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${dir}/calls"
case "$1 $2" in
  "api repos/RiparianAi/racode/git/ref/tags/"*)
    [[ -n "$FAKE_TAG_SHA" ]] && { echo "$FAKE_TAG_SHA"; exit 0; }
    echo "gh: $FAKE_TAG_LOOKUP_ERROR" >&2
    exit 1 ;;
  "release view") case "$FAKE_RELEASE" in draft) echo true ;; published) echo false ;; *) exit 1 ;; esac ;;
esac
`,
          { mode: 0o755 },
        );
        const result = NodeChildProcess.spawnSync("bash", ["-c", publish], {
          cwd: dir,
          encoding: "utf8",
          env: {
            PATH: `${NodePath.join(dir, "bin")}:${process.env.PATH}`,
            GITHUB_REPOSITORY: "RiparianAi/racode",
            GH_TOKEN: "test",
            TAG: tag,
            TARGET: "a".repeat(40),
            KEY_SET: keySet,
            DRAFT_ONLY: draftOnly,
            NOTES: "On-Prem edition of RA Code.",
            FAKE_RELEASE: release,
            FAKE_TAG_SHA: tagSha,
            FAKE_TAG_LOOKUP_ERROR: tagLookupError,
          },
        });
        const callsFile = NodePath.join(dir, "calls");
        const calls = NodeFS.existsSync(callsFile)
          ? NodeFS.readFileSync(callsFile, "utf8").split("\n").filter(Boolean)
          : [];
        return { status: result.status, stdout: result.stdout, calls };
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    };
    const writes = (calls) => calls.filter((c) => /^release (create|upload|edit|delete)/.test(c));

    let r = run({ keySet: "stage", release: "published" });
    NodeAssert.equal(r.status, 1);
    NodeAssert.match(r.stdout, /already published/);
    NodeAssert.deepEqual(writes(r.calls), []);

    r = run({ keySet: "stage", tagSha: "c".repeat(40) });
    NodeAssert.equal(r.status, 1);
    NodeAssert.deepEqual(writes(r.calls), []);

    r = run({ keySet: "stage", tagLookupError: "Server Error (HTTP 502)" });
    NodeAssert.equal(r.status, 1);
    NodeAssert.match(r.stdout, /Could not look up tag/);
    NodeAssert.deepEqual(writes(r.calls), []);

    r = run({ keySet: "dev" });
    NodeAssert.equal(r.status, 1);
    NodeAssert.deepEqual(writes(r.calls), []);

    r = run({ keySet: "stage", tag: "v0.1.16" });
    NodeAssert.equal(r.status, 0, r.stdout);
    const [create, edit] = writes(r.calls);
    NodeAssert.match(create, /^release create v0\.1\.16 release-assets\/SHA256SUMS .*--draft /);
    NodeAssert.match(
      edit,
      /^release edit v0\.1\.16 .*--draft=false .*--latest=false --prerelease$/,
    );
    NodeAssert.match(edit, /\(stage keys, not for production\)/);
    NodeAssert.match(edit, /never pin it in Riparian V2's internal\/racodedist\/pin\.json/);

    r = run({ keySet: "prod", tag: "v0.2.0", tagSha: "a".repeat(40) });
    NodeAssert.equal(r.status, 0, r.stdout);
    const prodEdit = writes(r.calls).at(-1);
    NodeAssert.match(prodEdit, /--latest=false$/);
    NodeAssert.doesNotMatch(prodEdit, /--prerelease|not for production/);

    r = run({ keySet: "prod", tag: "v0.2.0-onprem.1" });
    NodeAssert.match(writes(r.calls).at(-1), /--latest=false --prerelease$/);

    r = run({ keySet: "stage", release: "draft" });
    NodeAssert.equal(r.status, 0, r.stdout);
    NodeAssert.deepEqual(
      writes(r.calls).map((c) => c.split(" ").slice(0, 2).join(" ")),
      ["release upload", "release edit"],
    );
    NodeAssert.match(writes(r.calls)[0], /--clobber/);

    const draftEdit = (edit, keySet) => {
      NodeAssert.match(edit, new RegExp(`--target ${"a".repeat(40)} `));
      NodeAssert.match(edit, /--title RiparianAi Code \(RA Code\) On-Prem v0\.1\.16-onprem\.1/);
      NodeAssert.match(edit, /--notes /);
      if (keySet === "stage") NodeAssert.match(edit, /\(stage keys, not for production\)/);
      else NodeAssert.doesNotMatch(edit, /not for production/);
      NodeAssert.doesNotMatch(edit, /--draft|--latest|--prerelease/);
    };

    r = run({ keySet: "stage", draftOnly: "true" });
    NodeAssert.equal(r.status, 0, r.stdout);
    NodeAssert.deepEqual(
      writes(r.calls).map((c) => c.split(" ").slice(0, 2).join(" ")),
      ["release create", "release edit"],
    );
    NodeAssert.match(writes(r.calls)[0], /--draft /);
    draftEdit(writes(r.calls)[1], "stage");
    NodeAssert.match(r.stdout, /unpublished draft.*--draft=false --latest=false --prerelease$/m);

    // A re-run onto an existing draft retargets it and refreshes its title and notes.
    for (const keySet of ["stage", "prod"]) {
      r = run({ keySet, draftOnly: "true", release: "draft" });
      NodeAssert.equal(r.status, 0, r.stdout);
      NodeAssert.deepEqual(
        writes(r.calls).map((c) => c.split(" ").slice(0, 2).join(" ")),
        ["release upload", "release edit"],
      );
      draftEdit(writes(r.calls)[1], keySet);
    }

    r = run({ keySet: "stage", draftOnly: "true", release: "published" });
    NodeAssert.equal(r.status, 1);
    NodeAssert.deepEqual(writes(r.calls), []);

    r = run({ keySet: "stage", draftOnly: "" });
    NodeAssert.equal(r.status, 1);
    NodeAssert.deepEqual(writes(r.calls), []);
  },
);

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

// release-desktop.yml, which every platform leg calls, and the edition settings it receives.
const desktop = read("release-desktop.yml");
const [desktopHeader, desktopBody] = desktop.split(/^jobs:\n/m);
const desktopJobs = jobsOf(desktopBody);
const desktopInputs = (() => {
  const block = /^ {4}inputs:\n((?: {6}.*\n| {8}.*\n|\n)+)/m.exec(desktopHeader)[1];
  const found = {};
  for (const [, name, fields] of block.matchAll(/^ {6}([\w-]+):\n((?: {8}.*\n)+)/gm)) {
    found[name] = Object.fromEntries(
      Array.from(fields.matchAll(/^ {8}([\w-]+): (.*)$/gm), (m) => [m[1], m[2]]),
    );
  }
  return found;
})();
const mapping = (text) =>
  Object.fromEntries(Array.from(text.matchAll(/^ +([\w-]+): (.*)$/gm), (m) => [m[1], m[2]]));
const withOf = (block) => mapping(/^ {4}with:\n((?: {6}.*\n)+)/m.exec(block)?.[1] ?? "");
const jobEnvOf = (block) => mapping(/^ {4}env:\n((?: {6}.*\n)+)/m.exec(block)?.[1] ?? "");
const stepNamed = (block, name) => {
  const found = steps(block).find((step) => step.startsWith(`name: ${name}\n`));
  NodeAssert.ok(found, `step ${name}`);
  return found;
};
const stepEnvOf = (step) => mapping(/^ {8}env:\n((?: {10}.*\n)+)/m.exec(step)?.[1] ?? "");
const stepRun = (step) => /^ {8}run: (\|\n((?: {10}.*\n|\n)*)|.*)$/m.exec(step)?.[2];

const CLOUD_ONLY_INPUTS = [
  "clerk_publishable_key",
  "clerk_jwt_template",
  "clerk_cli_oauth_client_id",
  "relay_url",
  "hosted_app_url",
  "riparian_install_base_url",
];
const RIPARIAN_ENV = {
  RIPARIAN_RELEASE: "${{ inputs.riparian_release && '1' || '' }}",
  RIPARIAN_EDITION: "${{ inputs.riparian_edition }}",
  RIPARIAN_KEY_SET: "${{ inputs.riparian_key_set }}",
  VITE_RIPARIAN_INSTALL_BASE_URL: "${{ inputs.riparian_install_base_url }}",
  RIPARIAN_AUTH_MODE: "${{ inputs.riparian_auth_mode }}",
  T3CODE_SELF_HOSTED_RELAY: "${{ inputs.self_hosted_relay }}",
};
const CLOUD_ENV = {
  T3CODE_CLERK_PUBLISHABLE_KEY: "${{ inputs.clerk_publishable_key }}",
  T3CODE_CLERK_JWT_TEMPLATE: "${{ inputs.clerk_jwt_template }}",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "${{ inputs.clerk_cli_oauth_client_id }}",
  T3CODE_RELAY_URL: "${{ inputs.relay_url }}",
  T3CODE_HOSTED_APP_URL: "${{ inputs.hosted_app_url }}",
};
const cloudOnly = (value) => value.startsWith("${{ needs.plan.outputs.edition == 'cloud' && ");

NodeTest.test("plan picks each mode's edition and channel", () => {
  const [plan] = runBlocks(jobs.plan).filter((run) => /out mode/.test(run));
  NodeAssert.match(
    plan,
    /out mode nightly; out build "\$build"; out edition cloud; out channel nightly$/m,
  );
  NodeAssert.match(
    plan,
    /out mode stable; out build true; out edition cloud; out channel stable$/m,
  );
  NodeAssert.match(
    plan,
    /out mode onprem; out build true; out edition onprem; out channel stable$/m,
  );
  NodeAssert.match(jobs.plan, /^ {6}edition: \$\{\{ steps\.plan\.outputs\.edition \}\}$/m);
});

NodeTest.test("the JS bundle gets On-Prem sign-in and Stage settings only for Cloud", () => {
  const env = jobEnvOf(jobs.build_bundle);
  NodeAssert.equal(env.RIPARIAN_EDITION, "${{ needs.plan.outputs.edition }}");
  NodeAssert.equal(
    env.RIPARIAN_AUTH_MODE,
    "${{ needs.plan.outputs.edition == 'onprem' && 'riparian' || '' }}",
  );
  NodeAssert.equal(
    env.T3CODE_SELF_HOSTED_RELAY,
    "${{ needs.plan.outputs.edition == 'onprem' && '1' || '' }}",
  );
  const stage = Object.entries(env).filter(([, value]) => /vars\.STAGE_/.test(value));
  NodeAssert.ok(stage.length >= 8);
  for (const [name, value] of stage) NodeAssert.ok(cloudOnly(value), `${name} is Cloud-only`);
});

NodeTest.test("every platform leg passes the edition settings release-desktop.yml declares", () => {
  for (const name of Object.keys(PLATFORM_LEGS)) {
    const inputs = withOf(jobs[name]);
    NodeAssert.equal(inputs.riparian_release, "true", name);
    NodeAssert.equal(inputs.riparian_edition, "${{ needs.plan.outputs.edition }}", name);
    NodeAssert.equal(inputs.riparian_key_set, "${{ needs.plan.outputs.key_set }}", name);
    NodeAssert.equal(
      inputs.riparian_auth_mode,
      "${{ needs.plan.outputs.edition == 'onprem' && 'riparian' || '' }}",
      name,
    );
    NodeAssert.equal(
      inputs.self_hosted_relay,
      "${{ needs.plan.outputs.edition == 'onprem' && '1' || '' }}",
      name,
    );
    NodeAssert.equal(inputs.release_channel, "${{ needs.plan.outputs.channel }}", name);
    for (const input of CLOUD_ONLY_INPUTS) {
      NodeAssert.ok(cloudOnly(inputs[input] ?? ""), `${name} gates ${input} on Cloud`);
      NodeAssert.match(inputs[input], / \|\| '' \}\}$/, `${name} empties ${input} for On-Prem`);
    }
    for (const [input, value] of Object.entries(inputs)) {
      NodeAssert.ok(desktopInputs[input], `release-desktop.yml declares ${input}`);
      if (desktopInputs[input].required === "true") {
        NodeAssert.doesNotMatch(value, /\|\| ''/, `${name} may pass an empty required ${input}`);
      }
    }
  }
});

NodeTest.test("release-desktop.yml carries the edition settings into every build", () => {
  for (const input of ["riparian_edition", "riparian_key_set", ...CLOUD_ONLY_INPUTS]) {
    NodeAssert.deepEqual(
      desktopInputs[input],
      { required: "false", default: '""', type: "string" },
      input,
    );
  }
  NodeAssert.deepEqual(desktopInputs.riparian_release, {
    required: "false",
    default: "false",
    type: "boolean",
  });
  for (const input of ["riparian_auth_mode", "self_hosted_relay"]) {
    NodeAssert.deepEqual(
      desktopInputs[input],
      { required: "false", default: '""', type: "string" },
      input,
    );
  }

  const build = desktopJobs.build;
  const env = jobEnvOf(build);
  for (const [name, value] of Object.entries({ ...RIPARIAN_ENV, ...CLOUD_ENV })) {
    NodeAssert.equal(env[name], value, `build env ${name}`);
  }
  for (const step of ["Build CLI single-executable", "Build desktop artifact"]) {
    const stepEnv = stepEnvOf(stepNamed(build, step));
    for (const name of [...Object.keys(RIPARIAN_ENV), ...Object.keys(CLOUD_ENV)]) {
      NodeAssert.ok(!(name in stepEnv), `${step} keeps the job's ${name}`);
    }
  }

  const stepNames = steps(build).map((step) => /^name: (.*)$/m.exec(step)?.[1]);
  NodeAssert.equal(
    stepNames.indexOf("Validate edition configuration"),
    stepNames.indexOf("Reject running an untrusted bundle") + 1,
  );
  NodeAssert.ok(
    stepNames.indexOf("Validate edition configuration") < stepNames.indexOf("Checkout"),
  );
  const validate = stepNamed(build, "Validate edition configuration");
  NodeAssert.doesNotMatch(validate, /^ {8}if:/m, "validation always runs");
  NodeAssert.doesNotMatch(stepRun(validate), /\$\{\{/);

  NodeAssert.match(
    stepRun(stepNamed(build, "Build desktop artifact")),
    /if \[\[ -n "\$\{RIPARIAN_EDITION:-\}" \]\]; then\n {12}args\+=\(--edition "\$RIPARIAN_EDITION"\)\n {10}fi\n/,
  );
  const launch = stepRun(stepNamed(build, "Launch check"));
  NodeAssert.match(
    launch,
    /if \[\[ "\$\{RIPARIAN_EDITION:-\}" == onprem \]\]; then\n.*--executable "\$RUNNER_TEMP\/squashfs-root\/racode-onprem"\n.*else\n.*--executable "\$RUNNER_TEMP\/squashfs-root\/racode"\n/,
  );

  const verify = stepNamed(desktopJobs.verify, "Verify packaged natives");
  NodeAssert.equal(stepEnvOf(verify).EDITION, "${{ inputs.riparian_edition || 'cloud' }}");
  NodeAssert.match(stepRun(verify), /--edition "\$EDITION"/);
});

NodeTest.test("release-desktop.yml refuses a build whose settings don't match its edition", () => {
  const script = stepRun(stepNamed(desktopJobs.build, "Validate edition configuration"));
  const cloud = {
    T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_x",
    T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
    T3CODE_RELAY_URL: "https://relay.example.com",
  };
  const stageCloud = {
    ...cloud,
    RIPARIAN_RELEASE: "1",
    RIPARIAN_EDITION: "cloud",
    RIPARIAN_KEY_SET: "stage",
    T3CODE_HOSTED_APP_URL: "https://code.example.com",
    VITE_RIPARIAN_INSTALL_BASE_URL: "https://app.example.com",
  };
  const onprem = {
    RIPARIAN_RELEASE: "1",
    RIPARIAN_EDITION: "onprem",
    RIPARIAN_KEY_SET: "stage",
    RIPARIAN_AUTH_MODE: "riparian",
    T3CODE_SELF_HOSTED_RELAY: "1",
  };
  // A called job sets every env key, to "" when its input is empty.
  const allKeys = [...Object.keys(RIPARIAN_ENV), ...Object.keys(CLOUD_ENV)];
  const shells = ["bash", ...(NodeFS.existsSync("/bin/bash") ? ["/bin/bash"] : [])];
  const run = (settings) =>
    shells.map((shell) => {
      const env = { PATH: process.env.PATH };
      for (const key of allKeys) env[key] = "";
      Object.assign(env, settings);
      const result = NodeChildProcess.spawnSync(shell, ["-c", script], { encoding: "utf8", env });
      if (result.status !== 0) NodeAssert.match(result.stdout, /^::error::/m, shell);
      return result.status;
    });
  const accepts = (settings, label) =>
    NodeAssert.ok(
      run(settings).every((status) => status === 0),
      `accepts ${label}`,
    );
  const refuses = (settings, label) =>
    NodeAssert.ok(
      run(settings).every((status) => status === 1),
      `refuses ${label}`,
    );

  accepts(cloud, "upstream's Cloud build");
  accepts({ ...cloud, RIPARIAN_EDITION: "cloud" }, "a Cloud build");
  accepts(stageCloud, "a Stage nightly or stable build");
  accepts(onprem, "an On-Prem release");

  refuses({ ...onprem, RIPARIAN_RELEASE: "" }, "On-Prem without RIPARIAN_RELEASE=1");
  refuses({ ...onprem, RIPARIAN_AUTH_MODE: "" }, "On-Prem without Riparian sign-in");
  refuses({ ...onprem, RIPARIAN_AUTH_MODE: "clerk" }, "On-Prem with Clerk sign-in");
  refuses({ ...onprem, T3CODE_SELF_HOSTED_RELAY: "" }, "On-Prem without the self-hosted relay");
  for (const [name, value] of Object.entries(stageCloud)) {
    if (name in onprem) continue;
    refuses({ ...onprem, [name]: value }, `On-Prem with ${name}`);
  }
  for (const edition of ["", "cloud"]) {
    for (const name of Object.keys(cloud)) {
      refuses({ ...cloud, RIPARIAN_EDITION: edition, [name]: "" }, `${edition} without ${name}`);
    }
    refuses(
      { ...cloud, RIPARIAN_EDITION: edition, RIPARIAN_AUTH_MODE: "riparian" },
      `${edition} with Riparian sign-in`,
    );
    refuses(
      { ...cloud, RIPARIAN_EDITION: edition, T3CODE_SELF_HOSTED_RELAY: "1" },
      `${edition} with the self-hosted relay`,
    );
  }
  for (const edition of ["OnPrem", "enterprise", " onprem"]) {
    refuses({ ...onprem, RIPARIAN_EDITION: edition }, `edition ${JSON.stringify(edition)}`);
  }
});
