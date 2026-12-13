// oxlint-disable effecttsgo/node-builtin-import -- Test fixtures write a real `hosts.json`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import type { RiparianEndpointPolicy } from "./RiparianConfig.ts";
import * as RiparianCli from "./RiparianCli.ts";
import { RiparianPolicy } from "./policy.ts";

export const CLOUD_POLICY: RiparianEndpointPolicy = { onPrem: false, serverBaseUrl: null };
export const ON_PREM_POLICY: RiparianEndpointPolicy = {
  onPrem: true,
  serverBaseUrl: "https://git.corp.example",
};

/** `ra` signed in to Cloud (active) and to an On-Prem server, as a mixed laptop would be. */
export const MIXED_HOSTS = {
  active_host: "app.riparian.ai",
  hosts: {
    "app.riparian.ai": {
      url: "https://app.riparian.ai",
      mode: "cloud",
      tenant: "acme",
      token: "rip_pat_CLOUDSECRET",
    },
    "git.corp.example": {
      url: "https://git.corp.example",
      mode: "self-hosted",
      tenant: "",
      token: "rip_pat_ONPREMSECRET",
    },
  },
};

export function writeHosts(hosts: unknown): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ra-config-"));
  NodeFS.writeFileSync(NodePath.join(dir, "hosts.json"), JSON.stringify(hosts), { mode: 0o600 });
  return dir;
}

export interface RecordedRun {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv | undefined;
}

export type RaResponder = (args: ReadonlyArray<string>) => {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
};

export const ok = (value: unknown) => ({ stdout: JSON.stringify(value) });
export const fail = (stderr: string, exitCode = 1) => ({ stderr, exitCode });

export const repo = (name: string, cloneUrl: string, extra: Record<string, unknown> = {}) => ({
  id: `repo_${name}`,
  name,
  clone_url: cloneUrl,
  created_at: "2026-12-01T00:00:00Z",
  created_by: "user_1",
  default_branch: "main",
  description: "",
  updated_at: "2026-12-01T00:00:00Z",
  ...extra,
});

/** A host whose only process is a scripted `ra`, recording every run. */
export function raHarness(input: {
  readonly hosts: unknown;
  readonly env?: Record<string, string>;
  readonly policy?: RiparianEndpointPolicy;
  readonly respond: RaResponder;
  readonly onPath?: boolean;
}) {
  const runs: RecordedRun[] = [];
  const configDir = writeHosts(input.hosts);
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (process) => {
    if (process.command !== RiparianCli.RA_COMMAND) {
      return Effect.die(`Unexpected ${process.command}`);
    }
    runs.push({ args: process.args, env: process.env });
    const answer = input.respond(process.args);
    return Effect.succeed(
      TestSourceControlHost.processOutput(answer.stdout ?? "", {
        stderr: answer.stderr ?? "",
        exitCode: ChildProcessSpawner.ExitCode(answer.exitCode ?? 0),
      }),
    );
  };
  const env = { RA_CONFIG_DIR: configDir, ...input.env };
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        Layer.provideMerge(RiparianCli.layer, TestSourceControlHost.layer({ process: { run } })),
      ),
      Effect.provideService(RiparianPolicy, input.policy ?? CLOUD_POLICY),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(SpawnExecutableResolution, (command) =>
        input.onPath === false ? undefined : `/usr/bin/${command}`,
      ),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(configDir, { recursive: true, force: true })),
      ),
    );
  return { runs, provide };
}
