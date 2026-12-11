import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  gitCredentialHosts,
  readRaConfig,
  type RiparianEndpointPolicy,
} from "@t3tools/source-control-riparian/server/config";

import { gitConfigEnv } from "../vcs/VcsProcess.ts";
import { riparianEndpointPolicy } from "./endpointPolicy.ts";

export const GIT_CREDENTIAL_SUBCOMMAND = "__git-credential-riparian";

/** The Git subcommands that talk to a remote, and so may need a credential. */
const NETWORK_SUBCOMMANDS = new Set(["clone", "fetch", "pull", "push", "ls-remote"]);

/** Git's global options that take their value as the next argument. */
const OPTIONS_WITH_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
]);

/** The subcommand of `git …args`, after any global options. */
export function gitSubcommand(args: ReadonlyArray<string>): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (OPTIONS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

/** A POSIX shell word; Git runs `!` helpers through `sh`, Git for Windows' too. */
function shellQuote(value: string, platform: NodeJS.Platform): string {
  const path = platform === "win32" ? value.replaceAll("\\", "/") : value;
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

/**
 * How Git runs this server as its credential helper: a single executable hosts the subcommand
 * itself; otherwise the server's own Node (or Electron as Node) runs its entry script.
 */
export function credentialHelperCommand(input: {
  readonly platform: NodeJS.Platform;
  readonly executablePath: string;
  readonly isExecutable: boolean;
  readonly entryPath: string;
}): string {
  const executable = shellQuote(input.executablePath, input.platform);
  return input.isExecutable
    ? `!${executable} ${GIT_CREDENTIAL_SUBCOMMAND}`
    : `!NODE_OPTIONS= ELECTRON_RUN_AS_NODE=1 ${executable} ${shellQuote(input.entryPath, input.platform)} ${GIT_CREDENTIAL_SUBCOMMAND}`;
}

/**
 * `GIT_CONFIG_*` entries that make Git ask RA Code, and only RA Code, for the password of each
 * Riparian server `ra` holds an API token for. Empty for local Git commands, and when `ra` holds
 * none: the token itself never enters the environment, argv or `.git/config`.
 */
export function riparianGitCredentialConfig(input: {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly policy: RiparianEndpointPolicy;
  readonly helper: () => string;
}): NodeJS.ProcessEnv {
  const subcommand = gitSubcommand(input.args);
  if (subcommand === undefined || !NETWORK_SUBCOMMANDS.has(subcommand)) return {};
  const hosts = gitCredentialHosts(
    readRaConfig(input.env, input.platform, input.homeDirectory),
    input.env,
    input.policy,
  );
  if (hosts.length === 0) return {};
  const helper = input.helper();
  const added: NodeJS.ProcessEnv = {};
  for (const host of hosts) {
    for (const [key, value] of [
      // An empty helper first clears the user's helpers for this origin, so none stores the token.
      [`credential.${host.baseUrl}.helper`, ""],
      [`credential.${host.baseUrl}.helper`, helper],
      // The path lets the helper check a tenant-bound login against `/<tenant>/<name>.git`.
      [`credential.${host.baseUrl}.useHttpPath`, "true"],
    ] as const) {
      Object.assign(added, gitConfigEnv({ ...input.env, ...added }, key, value, input.platform));
    }
  }
  return added;
}

/** `riparianGitCredentialConfig` for a Git command this server is about to run. */
export const riparianGitCredentialEnv = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const subcommand = gitSubcommand(args);
  if (subcommand === undefined || !NETWORK_SUBCOMMANDS.has(subcommand)) return {};
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const executablePath = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const path = yield* Path.Path;
  const fromSource = import.meta.url.endsWith(".ts");
  const entryPath = yield* path
    .fromFileUrl(new URL(fromSource ? "../bin.ts" : "./bin.mjs", import.meta.url))
    .pipe(Effect.orElseSucceed(() => ""));
  return riparianGitCredentialConfig({
    args,
    env,
    platform,
    homeDirectory,
    policy: riparianEndpointPolicy(env),
    helper: () =>
      credentialHelperCommand({
        platform,
        executablePath,
        isExecutable,
        entryPath,
      }),
  });
});
