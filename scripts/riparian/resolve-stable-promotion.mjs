#!/usr/bin/env node
// Resolves the nightly a `promote-stable` dispatch promotes, from a successful main push run's
// `nightly-pointer` artifact. Reads GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_API_URL and the optional
// NIGHTLY_VERSION, COMMIT (for an expired pointer) and VERSION (an explicit X.Y.Z) from the
// environment, never argv, and writes its outputs to $GITHUB_OUTPUT.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const WORKFLOW_PATH = ".github/workflows/riparian-t3code-release.yml";
export const POINTER_ARTIFACT = "nightly-pointer";
const NUM = "(?:0|[1-9]\\d{0,8})";
const STABLE = new RegExp(`^(${NUM})\\.(${NUM})\\.(${NUM})$`, "u");
const NIGHTLY = new RegExp(
  `^(${NUM}\\.${NUM}\\.${NUM})-nightly\\.2\\d{3}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\.[1-9]\\d{0,9}$`,
  "u",
);
const SHA1 = /^[0-9a-f]{40}$/u;
const POINTER_KEYS = [
  "app",
  "commit",
  "prefix",
  "published_at",
  "schema",
  "sha256sums_sha256",
  "version",
];
const MAX_RUNS = 300;

export class PromotionError extends Error {}
const fail = (message) => {
  throw new PromotionError(message);
};

export function compareStable(a, b) {
  const x = STABLE.exec(a);
  const y = STABLE.exec(b);
  if (!x || !y) fail(`Can't compare ${a} and ${b} as X.Y.Z versions.`);
  for (const index of [1, 2, 3]) {
    const diff = Number(x[index]) - Number(y[index]);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

/** Validates the dispatch inputs before anything reads them. */
export function validateInputs({ nightlyVersion = "", commit = "", version = "" }) {
  if (nightlyVersion && !NIGHTLY.test(nightlyVersion)) {
    fail(`nightly_version ${JSON.stringify(nightlyVersion)} isn't X.Y.Z-nightly.YYYYMMDD.N.`);
  }
  if (commit && !SHA1.test(commit))
    fail("commit must be a full 40-character lowercase commit SHA.");
  if (commit && !nightlyVersion)
    fail("commit needs nightly_version: it names that nightly's commit.");
  if (version && !STABLE.test(version)) fail(`version ${JSON.stringify(version)} isn't X.Y.Z.`);
  return { nightlyVersion, commit, version };
}

/** Checks a pointer is exactly the seven-field schema-1 CURRENT.json for t3code nightly. */
export function validatePointer(pointer) {
  if (!pointer || typeof pointer !== "object" || Array.isArray(pointer))
    fail("The pointer isn't an object.");
  if (Object.keys(pointer).toSorted().join(",") !== POINTER_KEYS.join(",")) {
    fail(`The pointer must have exactly ${POINTER_KEYS.join(", ")}.`);
  }
  const {
    schema,
    app,
    version,
    prefix,
    sha256sums_sha256: sums,
    commit,
    published_at: at,
  } = pointer;
  if (schema !== 1 || app !== "t3code") fail("The pointer isn't a schema-1 t3code pointer.");
  if (typeof version !== "string" || !NIGHTLY.test(version))
    fail("The pointer names no nightly version.");
  if (prefix !== `t3code/nightly/builds/${version}/`)
    fail("The pointer's prefix doesn't match its version.");
  if (typeof sums !== "string" || !/^[0-9a-f]{64}$/u.test(sums))
    fail("The pointer has no SHA256SUMS digest.");
  if (typeof commit !== "string" || !SHA1.test(commit)) fail("The pointer has no commit SHA.");
  if (typeof at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(at)) {
    fail("The pointer has no published_at time.");
  }
  return pointer;
}

/** Checks a run is a successful push to main of this workflow in this repository. */
export function validateRun(run, repository) {
  const problems = [];
  if (run.repository?.full_name !== repository) problems.push("another repository");
  if (run.head_repository?.full_name !== repository) problems.push("a fork's head");
  if (run.path !== WORKFLOW_PATH) problems.push(`workflow ${run.path}`);
  if (run.event !== "push") problems.push(`a ${run.event} event`);
  if (run.head_branch !== "main") problems.push(`branch ${run.head_branch}`);
  if (run.conclusion !== "success") problems.push(`conclusion ${run.conclusion}`);
  if (!SHA1.test(run.head_sha ?? "")) problems.push("no head SHA");
  return problems;
}

/** The stable version a nightly promotes to: its X.Y.Z, or an explicit version at least that. */
export function stableVersionFor(nightlyVersion, explicit, existingStableTags) {
  const base =
    NIGHTLY.exec(nightlyVersion)?.[1] ?? fail(`${nightlyVersion} isn't a nightly version.`);
  const stable = explicit || base;
  if (compareStable(stable, base) < 0) {
    fail(`version ${stable} is below ${base}, the version ${nightlyVersion} was built to become.`);
  }
  for (const tag of existingStableTags) {
    const existing = /^riparian-stage-v(.+)$/u.exec(tag)?.[1];
    if (!existing || !STABLE.test(existing)) continue;
    if (compareStable(stable, existing) <= 0) {
      fail(`Stage stable ${existing} is already promoted; ${stable} must be higher.`);
    }
  }
  return stable;
}

/**
 * Finds the nightly to promote. `github` provides `get(path)` (parsed JSON, `null` on 404) and
 * `readPointer(artifact)` (the parsed CURRENT.json in a `nightly-pointer` artifact).
 */
export async function resolvePromotion({ github, repository, inputs }) {
  const { nightlyVersion, commit, version } = validateInputs(inputs);
  let found;
  let scanned = 0;
  for (let page = 1; !found && scanned < MAX_RUNS; page += 1) {
    const { workflow_runs: runs = [] } = await github.get(
      `/repos/${repository}/actions/workflows/riparian-t3code-release.yml/runs?branch=main&event=push&status=success&per_page=100&page=${page}`,
    );
    if (runs.length === 0) break;
    for (const run of runs) {
      scanned += 1;
      if (validateRun(run, repository).length > 0) continue;
      const { artifacts = [] } = await github.get(
        `/repos/${repository}/actions/runs/${run.id}/artifacts?name=${POINTER_ARTIFACT}&per_page=10`,
      );
      const artifact = artifacts.find((item) => item.name === POINTER_ARTIFACT && !item.expired);
      if (!artifact || artifact.workflow_run?.id !== run.id) continue;
      let pointer;
      try {
        pointer = validatePointer(await github.readPointer(artifact));
      } catch (error) {
        console.warn(
          `::warning::Skipping run ${run.id}: ${error instanceof Error ? error.message : error}`,
        );
        continue;
      }
      if (pointer.commit !== run.head_sha) {
        console.warn(`::warning::Skipping run ${run.id}: its pointer names another commit.`);
        continue;
      }
      if (nightlyVersion && pointer.version !== nightlyVersion) continue;
      found = {
        nightlyVersion: pointer.version,
        commit: pointer.commit,
        sums: pointer.sha256sums_sha256,
      };
      break;
    }
  }

  if (found && commit && found.commit !== commit) {
    fail(`${found.nightlyVersion} was built from ${found.commit}, not ${commit}.`);
  }
  if (!found && nightlyVersion && commit) {
    console.warn(
      `::warning::No nightly-pointer artifact for ${nightlyVersion}; promoting the given commit. verify_stable_source checks its signed R2 snapshot.`,
    );
    found = { nightlyVersion, commit, sums: "" };
  }
  if (!found) {
    fail(
      nightlyVersion
        ? `No successful push run on main published ${nightlyVersion}. If its pointer artifact expired, pass commit too.`
        : "No successful push run on main has a nightly-pointer artifact yet.",
    );
  }

  const comparison = await github.get(`/repos/${repository}/compare/${found.commit}...main`);
  if (!comparison || !["ahead", "identical"].includes(comparison.status)) {
    fail(`${found.commit} isn't on main.`);
  }
  const refs =
    (await github.get(`/repos/${repository}/git/matching-refs/tags/riparian-stage-v`)) ?? [];
  const tags = refs.map((ref) => ref.ref.replace(/^refs\/tags\//u, ""));
  const stableVersion = stableVersionFor(found.nightlyVersion, version, tags);
  return {
    nightly_version: found.nightlyVersion,
    commit: found.commit,
    stable_version: stableVersion,
    sha256sums_sha256: found.sums,
    pinned: nightlyVersion ? "true" : "false",
  };
}

export function createGitHub({ apiUrl, token }) {
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
  };
  return {
    async get(path) {
      const response = await fetch(`${apiUrl}${path}`, { headers });
      if (response.status === 404) return null;
      if (!response.ok) fail(`GET ${path} returned ${response.status}.`);
      return response.json();
    },
    async readPointer(artifact) {
      // GitHub answers with a redirect to signed storage, which must not see the token.
      const redirect = await fetch(artifact.archive_download_url, { headers, redirect: "manual" });
      const location = redirect.headers.get("location");
      if (redirect.status !== 302 || !location?.startsWith("https://")) {
        fail(`Downloading artifact ${artifact.id} returned ${redirect.status}, not a redirect.`);
      }
      const response = await fetch(location);
      if (!response.ok) fail(`Downloading artifact ${artifact.id} returned ${response.status}.`);
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nightly-pointer-"));
      try {
        const zip = NodePath.join(dir, "pointer.zip");
        NodeFS.writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
        const listing = NodeChildProcess.execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" });
        if (listing.trim() !== "CURRENT.json")
          fail(`Artifact ${artifact.id} must hold only CURRENT.json.`);
        const text = NodeChildProcess.execFileSync("unzip", ["-p", zip, "CURRENT.json"], {
          encoding: "utf8",
          maxBuffer: 64 * 1024,
        });
        return JSON.parse(text);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

async function main(env) {
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) fail("GITHUB_REPOSITORY is unset.");
  if (!env.GITHUB_TOKEN) fail("GITHUB_TOKEN is unset.");
  const result = await resolvePromotion({
    github: createGitHub({
      apiUrl: env.GITHUB_API_URL || "https://api.github.com",
      token: env.GITHUB_TOKEN,
    }),
    repository,
    inputs: { nightlyVersion: env.NIGHTLY_VERSION, commit: env.COMMIT, version: env.VERSION },
  });
  const lines = Object.entries(result).map(([key, value]) => `${key}=${value}\n`);
  if (env.GITHUB_OUTPUT) NodeFS.appendFileSync(env.GITHUB_OUTPUT, lines.join(""));
  process.stdout.write(lines.join(""));
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.env).catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
