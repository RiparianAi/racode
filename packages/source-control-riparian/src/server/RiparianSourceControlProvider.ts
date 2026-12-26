import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderError,
  type SourceControlFailureReason,
  type SourceControlProviderDiscoveryItem,
  type SourceControlRepositoryCloneUrls,
} from "@t3tools/contracts/sourceControl";
import {
  failedProbeHint,
  firstNonEmptyLine,
  isExecutableOnPath,
  providerAuth,
  type SourceControlManagedCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { RIPARIAN_KIND, RIPARIAN_CLOUD_HOSTS } from "../shared/definition.ts";
import {
  gitCredentialHosts,
  installHint,
  normalizeHostUrl,
  ON_PREM_WITHOUT_SERVER_HINT,
  readRaConfig,
  SESSION_TOKEN_HINT,
  signInHint,
} from "./RiparianConfig.ts";
import * as RiparianCli from "./RiparianCli.ts";

const isRiparianCliError = Schema.is(RiparianCli.RiparianCliError);
const LABEL = "RiparianAi";
const DISCOVERY_TIMEOUT = "10 seconds";

const PULL_REQUESTS_UNSUPPORTED = "RiparianAi pull requests are not available in RA Code yet.";

const FAILURE_REASONS: Partial<
  Record<RiparianCli.RiparianCliError["reason"], SourceControlFailureReason>
> = {
  "missing-tool": "missing-tool",
  unconfigured: "unauthenticated",
  unauthenticated: "unauthenticated",
  forbidden: "forbidden",
  "not-found": "not-found",
  unreachable: "unreachable",
  "invalid-input": "invalid",
};

const unsupported = (operation: string, cwd: string) =>
  new RiparianCli.RiparianCliError({
    operation,
    cwd,
    reason: "failed",
    detail: PULL_REQUESTS_UNSUPPORTED,
    userFacingDetail: PULL_REQUESTS_UNSUPPORTED,
  });

const invalidInput = (operation: string, cwd: string, detail: string) =>
  new RiparianCli.RiparianCliError({
    operation,
    cwd,
    reason: "invalid-input",
    detail,
    userFacingDetail: detail,
  });

/** `name`, `tenant/name`, or a clone URL, as a user types a Riparian repository. */
function parseRepositoryInput(input: string): {
  readonly tenant: string | null;
  readonly name: string;
  readonly origin: string | null;
} | null {
  const value = input.trim();
  if (/^https?:\/\//iu.test(value)) {
    const parsed = RiparianCli.parseCloneUrl(value);
    return parsed === null
      ? null
      : { tenant: parsed.tenant, name: parsed.name, origin: parsed.origin };
  }
  const parts = value.replace(/\.git$/iu, "").split("/");
  if (parts.length > 2) return null;
  const [first, second] = parts;
  const name = second ?? first ?? "";
  const tenant = second === undefined ? null : (first ?? "").toLowerCase();
  if (!RiparianCli.REPO_NAME_PATTERN.test(name)) return null;
  if (tenant !== null && !RiparianCli.isTenantSlug(tenant)) return null;
  return { tenant, name, origin: null };
}

const cloneUrls = (
  repository: RiparianCli.RiparianRepository,
): SourceControlRepositoryCloneUrls => ({
  nameWithOwner: repository.nameWithOwner,
  url: repository.cloneUrl,
  // Riparian serves git over HTTPS only.
  sshUrl: repository.cloneUrl,
});

export const makeDiscovery = Effect.gen(function* () {
  const cli = yield* RiparianCli.RiparianCli;
  const { process } = yield* SourceControlHost.SourceControlHost;

  const policy = cli.policy;

  const probe = Effect.fn("RiparianSourceControlProvider.discovery")(function* (cwd: string) {
    const hint = installHint(policy);
    const base = {
      kind: RIPARIAN_KIND,
      label: LABEL,
      executable: RiparianCli.RA_COMMAND,
      installHint: hint,
    };
    if (!(yield* isExecutableOnPath(RiparianCli.RA_COMMAND))) {
      return {
        ...base,
        status: "missing",
        version: Option.none(),
        detail: Option.none(),
        auth: providerAuth({ status: "unknown", detail: hint }),
      } satisfies SourceControlProviderDiscoveryItem;
    }
    const version = yield* process
      .run({
        operation: "source-control.discovery.probe",
        command: RiparianCli.RA_COMMAND,
        args: ["version"],
        cwd,
        timeoutMs: 5_000,
        maxOutputBytes: 8_000,
      })
      .pipe(Effect.result);
    if (version._tag === "Failure") {
      const repair = yield* failedProbeHint(
        { executable: RiparianCli.RA_COMMAND, versionArgs: ["version"], installHint: hint },
        version.failure,
      );
      return {
        ...base,
        status: "missing",
        installHint: repair,
        version: Option.none(),
        detail: Option.none(),
        auth: providerAuth({ status: "unknown", detail: repair }),
      } satisfies SourceControlProviderDiscoveryItem;
    }
    const available = {
      ...base,
      status: "available" as const,
      version: firstNonEmptyLine(version.success.stdout),
      detail: Option.none(),
    };
    const signedOut = (detail: string, host?: string) => ({
      ...available,
      auth: providerAuth({ status: "unauthenticated", detail, host }),
    });

    const resolution = yield* cli.resolveHost;
    if (resolution.status === "no-server") return signedOut(ON_PREM_WITHOUT_SERVER_HINT);
    if (resolution.status === "insecure") {
      return signedOut(
        `\`ra\` refuses plain HTTP to ${resolution.baseUrl}. Sign in to its https:// URL instead.`,
      );
    }
    if (resolution.status === "unconfigured") {
      return signedOut(`\`ra\` is not signed in. ${signInHint(policy, resolution.suggestedHost)}`);
    }
    const host = resolution.host;
    if (host.tokenKind !== "api") return signedOut(SESSION_TOKEN_HINT, host.key);

    const listed = yield* cli
      .listRepositories({ cwd, limit: 1 })
      .pipe(Effect.timeoutOption(DISCOVERY_TIMEOUT), Effect.result);
    if (listed._tag === "Success" && Option.isSome(listed.success)) {
      const { repositories } = listed.success.value;
      const tenant = repositories[0]?.tenant ?? (yield* cli.resolveTenant({ cwd, host }));
      return {
        ...available,
        auth: providerAuth({
          status: "authenticated",
          account: tenant ?? undefined,
          host: host.key,
        }),
      };
    }
    if (listed._tag === "Success") {
      return {
        ...available,
        auth: providerAuth({
          status: "unknown",
          host: host.key,
          detail: `${host.baseUrl} did not answer in time. Refresh to try again.`,
        }),
      };
    }
    const error = listed.failure;
    const detail =
      error.userFacingDetail ?? `\`ra\` could not list repositories on ${host.baseUrl}.`;
    switch (error.reason) {
      case "unreachable":
      case "failed":
      case "invalid-response":
        // A server that is down or a CLI hiccup must not read as signed out.
        return { ...available, auth: providerAuth({ status: "unknown", host: host.key, detail }) };
      default:
        return signedOut(detail, host.key);
    }
  });

  return {
    type: "managed-cli",
    kind: RIPARIAN_KIND,
    label: LABEL,
    installHint: installHint(policy),
    probe,
    /** An On-Prem server is recognized only when `ra` holds an API token for its exact origin. */
    refineUnknownRemote: Effect.fn("RiparianSourceControlProvider.refineUnknownRemote")(function* ({
      context,
    }) {
      const env = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      const home = yield* HostProcess.HomeDirectory;
      const parsed = RiparianCli.parseCloneUrl(context.remoteUrl);
      if (parsed === null) return null;
      const known = gitCredentialHosts(readRaConfig(env, platform, home), env, policy).some(
        (host) => host.baseUrl === parsed.origin,
      );
      const hostname = normalizeHostUrl(parsed.origin)?.key.replace(/:\d+$/u, "") ?? "";
      return known || (!policy.onPrem && RIPARIAN_CLOUD_HOSTS.has(hostname))
        ? { kind: RIPARIAN_KIND, name: LABEL, baseUrl: parsed.origin }
        : null;
    }),
  } satisfies SourceControlManagedCliDiscoverySpec;
});

export const make = Effect.gen(function* () {
  const cli = yield* RiparianCli.RiparianCli;
  const { git } = yield* SourceControlHost.SourceControlHost;

  const mapError = (operation: string, cwd: string, repository?: string) =>
    Effect.mapError(
      (cause: unknown) =>
        new SourceControlProviderError({
          provider: RIPARIAN_KIND,
          operation,
          cwd,
          command: RiparianCli.RA_COMMAND,
          ...(repository
            ? {
                repository: SourceControlProvider.transportSafeSourceControlErrorValue(repository),
              }
            : {}),
          ...(isRiparianCliError(cause) && FAILURE_REASONS[cause.reason]
            ? { reason: FAILURE_REASONS[cause.reason] }
            : {}),
          detail: isRiparianCliError(cause) ? cause.detail : "RiparianAi operation failed.",
          cause,
        }),
    );

  const findRepository = Effect.fn("RiparianSourceControlProvider.findRepository")(function* (
    cwd: string,
    operation: string,
    repository: string,
  ) {
    const parsed = parseRepositoryInput(repository);
    if (parsed === null) {
      return yield* invalidInput(
        operation,
        cwd,
        "Enter a RiparianAi repository as `name`, `tenant/name`, or its clone URL.",
      );
    }
    const { host, repositories } = yield* cli.listRepositories({ cwd });
    const notFound = () =>
      new RiparianCli.RiparianCliError({
        operation,
        cwd,
        reason: "not-found",
        detail: SourceControlProvider.repositoryNotFoundDetail(repository),
        userFacingDetail: SourceControlProvider.repositoryNotFoundDetail(repository),
      });
    if (parsed.origin !== null && parsed.origin !== host.baseUrl) return yield* notFound();
    const match =
      repositories.find((entry) => entry.name === parsed.name) ??
      repositories.find((entry) => entry.name.toLowerCase() === parsed.name.toLowerCase());
    if (match === undefined || (parsed.tenant !== null && parsed.tenant !== match.tenant)) {
      return yield* notFound();
    }
    return match;
  });

  const remoteUrlOf = (cwd: string, context?: SourceControlProvider.SourceControlProviderContext) =>
    context
      ? Effect.succeed<string | null>(context.remoteUrl)
      : git.resolvePrimaryRemoteName(cwd).pipe(
          Effect.flatMap((remote) => git.readConfigValue(cwd, `remote.${remote}.url`)),
          Effect.orElseSucceed(() => null),
        );

  return SourceControlProvider.SourceControlProvider.of({
    kind: RIPARIAN_KIND,

    listChangeRequests: Effect.fn("RiparianSourceControlProvider.listChangeRequests")(function* () {
      return yield* Effect.succeed([]);
    }),
    getChangeRequest: Effect.fn("RiparianSourceControlProvider.getChangeRequest")(
      function* (input) {
        return yield* unsupported("getChangeRequest", input.cwd);
      },
      (effect, input) => effect.pipe(mapError("getChangeRequest", input.cwd)),
    ),
    createChangeRequest: Effect.fn("RiparianSourceControlProvider.createChangeRequest")(
      function* (input) {
        return yield* unsupported("createChangeRequest", input.cwd);
      },
      (effect, input) => effect.pipe(mapError("createChangeRequest", input.cwd)),
    ),
    checkoutChangeRequest: Effect.fn("RiparianSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        return yield* unsupported("checkoutChangeRequest", input.cwd);
      },
      (effect, input) => effect.pipe(mapError("checkoutChangeRequest", input.cwd)),
    ),

    listRepositories: Effect.fn("RiparianSourceControlProvider.listRepositories")(
      function* (input) {
        const { repositories } = yield* cli.listRepositories(input);
        return repositories.map((repository) => ({
          nameWithOwner: repository.nameWithOwner,
          name: repository.name,
          url: repository.cloneUrl,
          sshUrl: repository.cloneUrl,
          description: repository.description,
          defaultBranch: repository.defaultBranch,
        }));
      },
      (effect, input) => effect.pipe(mapError("listRepositories", input.cwd)),
    ),

    getRepositoryCloneUrls: Effect.fn("RiparianSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        return cloneUrls(
          yield* findRepository(input.cwd, "getRepositoryCloneUrls", input.repository),
        );
      },
      (effect, input) =>
        effect.pipe(mapError("getRepositoryCloneUrls", input.cwd, input.repository)),
    ),

    createRepository: Effect.fn("RiparianSourceControlProvider.createRepository")(
      function* (input) {
        if (input.visibility === "public") {
          return yield* invalidInput(
            "createRepository",
            input.cwd,
            "RiparianAi repositories are private to your workspace. Choose private visibility.",
          );
        }
        const parsed = parseRepositoryInput(input.repository);
        if (parsed === null || parsed.origin !== null) {
          return yield* invalidInput(
            "createRepository",
            input.cwd,
            "Name the repository with 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit.",
          );
        }
        if (parsed.tenant !== null) {
          const resolution = yield* cli.resolveHost;
          const tenant =
            resolution.status === "ok"
              ? yield* cli.resolveTenant({ cwd: input.cwd, host: resolution.host })
              : null;
          if (tenant !== parsed.tenant) {
            return yield* invalidInput(
              "createRepository",
              input.cwd,
              tenant === null
                ? "RA Code could not verify your RiparianAi workspace. Enter only the repository name."
                : `RiparianAi repositories belong to your workspace, ${tenant}. Enter only the repository name.`,
            );
          }
        }
        return cloneUrls(
          yield* cli.createRepository({ cwd: input.cwd, name: parsed.name, empty: true }),
        );
      },
      (effect, input) => effect.pipe(mapError("createRepository", input.cwd, input.repository)),
    ),

    getDefaultBranch: Effect.fn("RiparianSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const remoteUrl = yield* remoteUrlOf(input.cwd, input.context);
        const parsed = remoteUrl === null ? null : RiparianCli.parseCloneUrl(remoteUrl);
        if (parsed === null) return null;
        const { repositories } = yield* cli.listRepositories({ cwd: input.cwd });
        return (
          repositories.find(
            (repository) => repository.name === parsed.name && repository.tenant === parsed.tenant,
          )?.defaultBranch ?? null
        );
      },
      (effect, input) => effect.pipe(mapError("getDefaultBranch", input.cwd)),
    ),
  });
});
