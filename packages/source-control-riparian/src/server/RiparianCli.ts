/**
 * Talks to Riparian through the `ra` CLI, which holds the token. RA Code picks one server from
 * `ra`'s logins without a request (`RiparianConfig`), then names it with `--host` on every
 * command, so `ra` never probes another saved server. No token is ever put on argv.
 *
 * @module source-control-riparian/server/RiparianCli
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import {
  normalizeHostUrl,
  readRaConfig,
  redactSecrets,
  resolveRiparianHost,
  type ResolvedRiparianHost,
  type RiparianEndpointPolicy,
  type RiparianHostResolution,
} from "./RiparianConfig.ts";
import { RiparianPolicy } from "./policy.ts";

export const RA_COMMAND = "ra";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 8_000_000;

/** The server's repository name rule (`api/openapi/repos.yaml`). */
export const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
/** The server's tenant slug rule (`internal/tenantslug`), checked after lowercasing. */
const TENANT_SLUG_PATTERN = /^(?=.{1,63}$)[a-z0-9]+(?:(?:_|__|-+)[a-z0-9]+)*$/u;

export class RiparianCliError extends Schema.TaggedError<RiparianCliError>()("RiparianCliError", {
  operation: Schema.String,
  cwd: Schema.String,
  detail: Schema.String,
  /** Fixed product text, safe to show the user. */
  userFacingDetail: Schema.optional(Schema.String),
  reason: Schema.Literals([
    "missing-tool",
    "outdated-tool",
    "unconfigured",
    "unauthenticated",
    "forbidden",
    "not-found",
    "invalid-input",
    "unreachable",
    "invalid-response",
    "failed",
  ]),
  httpStatus: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Riparian failed in ${this.operation}: ${this.detail}`;
  }
}

/** One repository as `ra repo list --json` and `ra repo create --json` print it (`cliapi.Repo`). */
const RaRepoSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  clone_url: Schema.optional(Schema.String),
  default_branch: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
});
type RaRepo = typeof RaRepoSchema.Type;
const RaRepoListSchema = Schema.Array(RaRepoSchema);

/** `GET /api/v1/workspace` names the tenant `slug`; the `/api/v1/actions` fallback `tenant_slug`. */
const RaWorkspaceSchema = Schema.Struct({
  slug: Schema.optional(Schema.String),
  tenant_slug: Schema.optional(Schema.String),
});

export interface RiparianRepository {
  readonly name: string;
  readonly tenant: string;
  readonly nameWithOwner: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string | null;
  readonly description: string | null;
}

export interface RiparianAuthProbe {
  readonly host: ResolvedRiparianHost;
  readonly tenant: string | null;
}

/** The tenant and name a Riparian clone URL names: `<origin>/<tenant>/<name>.git`. */
export function parseCloneUrl(
  raw: string,
): { readonly origin: string; readonly tenant: string; readonly name: string } | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u.exec(url.pathname);
  const tenant = match?.[1]?.toLowerCase();
  const name = match?.[2];
  if (!tenant || !name || !TENANT_SLUG_PATTERN.test(tenant) || !REPO_NAME_PATTERN.test(name)) {
    return null;
  }
  const origin = normalizeHostUrl(url.origin)?.baseUrl;
  return origin ? { origin, tenant, name } : null;
}

export const isTenantSlug = (value: string | undefined): value is string =>
  value !== undefined && TENANT_SLUG_PATTERN.test(value);

/** A failed `ra` command, read from its exit code and stderr. */
function classifyRaFailure(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly host: string;
  readonly exitCode: number;
  readonly stderr: string;
}): RiparianCliError {
  const text = redactSecrets(input.stderr);
  const line =
    text
      .split(/\r?\n/u)
      .map((entry) => entry.trim().replace(/^(?:error|ra):\s*/iu, ""))
      .find((entry) => entry.length > 0) ?? "`ra` failed.";
  const status = /\bHTTP (\d{3})\b/u.exec(text)?.[1];
  const httpStatus = status === undefined ? undefined : Number(status);
  const base = { operation: input.operation, cwd: input.cwd, detail: line };
  const fixed = (reason: RiparianCliError["reason"], userFacingDetail: string): RiparianCliError =>
    new RiparianCliError({
      ...base,
      reason,
      userFacingDetail,
      ...(httpStatus === undefined ? {} : { httpStatus }),
    });

  if (input.exitCode === 1 && /flag provided but not defined: -+empty\b/iu.test(text)) {
    return fixed(
      "outdated-tool",
      "This `ra` is too old to publish an existing repository. Update it with `ra update`, then try again.",
    );
  }
  if (input.exitCode === 2 && /unknown (?:command|flag)/iu.test(text)) {
    return fixed(
      "outdated-tool",
      "This `ra` is too old to manage repositories. Update it with `ra update`, then try again.",
    );
  }
  if (httpStatus === 401) {
    return fixed(
      "unauthenticated",
      `${input.host} rejected \`ra\`'s token. Sign in again with \`ra auth login --host ${input.host} --with-token\`.`,
    );
  }
  if (httpStatus === 403) {
    return fixed(
      "forbidden",
      input.operation === "createRepository"
        ? `\`ra\`'s token for ${input.host} cannot create repositories. Sign in with an API token that has the \`repo:write\` scope.`
        : `\`ra\`'s token for ${input.host} cannot read repositories. Sign in with an API token that has the \`repo:read\` scope.`,
    );
  }
  if (httpStatus === 404) {
    return fixed("not-found", `${input.host} does not serve RiparianAi repositories yet.`);
  }
  if (httpStatus === 409) {
    return fixed("invalid-input", "A repository with that name already exists.");
  }
  if (
    (httpStatus !== undefined && httpStatus >= 500) ||
    /dial tcp|no such host|connection refused|i\/o timeout|deadline exceeded|network is unreachable|tls handshake|EOF/iu.test(
      text,
    )
  ) {
    return fixed(
      "unreachable",
      `Could not reach ${input.host}. Check your connection and try again.`,
    );
  }
  if (/not logged in|no auth token/iu.test(text)) {
    return fixed(
      "unconfigured",
      `\`ra\` is not signed in to ${input.host}. Run \`ra auth login --host ${input.host} --with-token\`.`,
    );
  }
  return new RiparianCliError({
    ...base,
    reason: "failed",
    ...(httpStatus === undefined ? {} : { httpStatus }),
  });
}

export class RiparianCli extends Context.Service<
  RiparianCli,
  {
    /** Which servers this build may reach, fixed when the driver is built. */
    readonly policy: RiparianEndpointPolicy;
    /** The one server `ra` will be pointed at, chosen without a request. */
    readonly resolveHost: Effect.Effect<RiparianHostResolution>;
    /** Lists repositories, `limit` at most, and verifies `repo:read` while at it. */
    readonly listRepositories: (input: {
      readonly cwd: string;
      readonly limit?: number;
    }) => Effect.Effect<
      {
        readonly host: ResolvedRiparianHost;
        readonly repositories: ReadonlyArray<RiparianRepository>;
      },
      RiparianCliError
    >;
    /** Creates a repository; with `empty`, one with no commits, ready for a first push. */
    readonly createRepository: (input: {
      readonly cwd: string;
      readonly name: string;
      readonly empty?: boolean;
    }) => Effect.Effect<RiparianRepository, RiparianCliError>;
    /** The tenant slug `ra`'s token belongs to, when it can be verified. */
    readonly resolveTenant: (input: {
      readonly cwd: string;
      readonly host: ResolvedRiparianHost;
      readonly firstCloneUrl?: string | undefined;
    }) => Effect.Effect<string | null>;
  }
>()("@t3tools/source-control-riparian/server/RiparianCli") {}

const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const policy = yield* RiparianPolicy;

  const resolveHost = Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const home = yield* HostProcess.HomeDirectory;
    return resolveRiparianHost(readRaConfig(env, platform, home), env, policy);
  });

  const requireHost = (operation: string, cwd: string) =>
    Effect.flatMap(resolveHost, (resolution) => {
      if (resolution.status === "ok") return Effect.succeed(resolution.host);
      const userFacingDetail =
        resolution.status === "no-server"
          ? "This RA Code is On-Prem but has no Riparian server. Set RIPARIAN_SERVER_URL."
          : resolution.status === "insecure"
            ? `\`ra\` refuses plain HTTP to ${resolution.baseUrl}. Use an https:// URL.`
            : "`ra` is not signed in. Run `ra auth login --with-token` with an API token.";
      return Effect.fail(
        new RiparianCliError({
          operation,
          cwd,
          reason: "unconfigured",
          detail: userFacingDetail,
          userFacingDetail,
        }),
      );
    });

  /** `ra --host <server> --json …args`, with `RA_*` overrides cleared unless meant for it. */
  const run = Effect.fn("RiparianCli.run")(function* (input: {
    readonly cwd: string;
    readonly operation: string;
    readonly host: ResolvedRiparianHost;
    readonly args: ReadonlyArray<string>;
  }) {
    const output = yield* process
      .run({
        operation: `riparian.${input.operation}`,
        command: RA_COMMAND,
        args: ["--host", input.host.baseUrl, "--json", ...input.args],
        cwd: input.cwd,
        env: {
          RA_HOST: "",
          ...(input.host.envApplies ? {} : { RA_TOKEN: "", RA_TENANT: "" }),
        },
        allowNonZeroExit: true,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.mapError((cause) => {
          const missing = isMissingExecutable(cause);
          const detail = missing
            ? "The RiparianAi CLI (`ra`) is not installed."
            : "`ra` could not be run.";
          return new RiparianCliError({
            operation: input.operation,
            cwd: input.cwd,
            reason: missing ? "missing-tool" : "failed",
            detail,
            userFacingDetail: detail,
            cause,
          });
        }),
      );
    if (output.exitCode !== 0) {
      return yield* classifyRaFailure({
        operation: input.operation,
        cwd: input.cwd,
        host: input.host.baseUrl,
        exitCode: output.exitCode,
        stderr: output.stderr,
      });
    }
    return output.stdout;
  });

  const decode = <A>(
    schema: Schema.Codec<A, unknown, never, never>,
    stdout: string,
    operation: string,
    cwd: string,
  ): Effect.Effect<A, RiparianCliError> => {
    const decoded = decodeJsonResult(schema)(stdout);
    if (Result.isSuccess(decoded)) return Effect.succeed(decoded.success);
    const detail = "`ra` printed output RA Code could not read. Update `ra` with `ra update`.";
    return Effect.fail(
      new RiparianCliError({
        operation,
        cwd,
        reason: "invalid-response",
        detail,
        userFacingDetail: detail,
      }),
    );
  };

  const resolveTenant = Effect.fn("RiparianCli.resolveTenant")(function* (input: {
    readonly cwd: string;
    readonly host: ResolvedRiparianHost;
    readonly firstCloneUrl?: string | undefined;
  }) {
    if (isTenantSlug(input.host.tenant)) return input.host.tenant;
    const fromClone = input.firstCloneUrl ? parseCloneUrl(input.firstCloneUrl) : null;
    if (fromClone !== null && fromClone.origin === input.host.baseUrl) return fromClone.tenant;
    const stdout = yield* run({
      cwd: input.cwd,
      operation: "resolveTenant",
      host: input.host,
      args: ["workspace"],
    }).pipe(Effect.option);
    if (stdout._tag === "None") return null;
    const workspace = yield* decode(
      RaWorkspaceSchema,
      stdout.value,
      "resolveTenant",
      input.cwd,
    ).pipe(Effect.option);
    if (workspace._tag === "None") return null;
    const slug = (workspace.value.slug ?? workspace.value.tenant_slug ?? "").trim().toLowerCase();
    return isTenantSlug(slug) ? slug : null;
  });

  /** A repository with a clone URL on `host`'s own origin, or null when none can be trusted. */
  const toRepository = (
    host: ResolvedRiparianHost,
    tenant: string | null,
    repo: RaRepo,
  ): RiparianRepository | null => {
    if (!REPO_NAME_PATTERN.test(repo.name)) return null;
    const parsed = repo.clone_url ? parseCloneUrl(repo.clone_url) : null;
    const trusted =
      parsed !== null &&
      parsed.origin === host.baseUrl &&
      parsed.name === repo.name &&
      (tenant === null || parsed.tenant === tenant);
    const owner = trusted ? parsed.tenant : tenant;
    if (owner === null) return null;
    return {
      name: repo.name,
      tenant: owner,
      nameWithOwner: `${owner}/${repo.name}`,
      cloneUrl: trusted
        ? (repo.clone_url ?? "").trim()
        : `${host.baseUrl}/${owner}/${repo.name}.git`,
      defaultBranch: repo.default_branch?.trim() || null,
      description: repo.description?.trim() || null,
    };
  };

  const listRepositories = Effect.fn("RiparianCli.listRepositories")(function* (input: {
    readonly cwd: string;
    readonly limit?: number;
  }) {
    const host = yield* requireHost("listRepositories", input.cwd);
    const limit = input.limit === undefined ? 0 : Math.max(1, Math.floor(input.limit));
    const stdout = yield* run({
      cwd: input.cwd,
      operation: "listRepositories",
      host,
      args: ["repo", "list", "--limit", String(limit)],
    });
    const repos = yield* decode(RaRepoListSchema, stdout, "listRepositories", input.cwd);
    const tenant = yield* resolveTenant({
      cwd: input.cwd,
      host,
      firstCloneUrl: repos.find((repo) => repo.clone_url)?.clone_url,
    });
    return {
      host,
      repositories: repos.flatMap((repo) => toRepository(host, tenant, repo) ?? []),
    };
  });

  const createRepository = Effect.fn("RiparianCli.createRepository")(function* (input: {
    readonly cwd: string;
    readonly name: string;
    readonly empty?: boolean;
  }) {
    const host = yield* requireHost("createRepository", input.cwd);
    if (!REPO_NAME_PATTERN.test(input.name)) {
      const detail =
        "Use 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit.";
      return yield* new RiparianCliError({
        operation: "createRepository",
        cwd: input.cwd,
        reason: "invalid-input",
        detail,
        userFacingDetail: detail,
      });
    }
    const stdout = yield* run({
      cwd: input.cwd,
      operation: "createRepository",
      host,
      args: ["repo", "create", input.name, ...(input.empty ? ["--empty"] : [])],
    });
    const repo = yield* decode(RaRepoSchema, stdout, "createRepository", input.cwd);
    const tenant = yield* resolveTenant({ cwd: input.cwd, host, firstCloneUrl: repo.clone_url });
    const repository = toRepository(host, tenant, repo);
    if (repository === null) {
      const detail = `Created ${input.name}, but could not work out its clone URL. Find it with \`ra repo list\`.`;
      return yield* new RiparianCliError({
        operation: "createRepository",
        cwd: input.cwd,
        reason: "invalid-response",
        detail,
        userFacingDetail: detail,
      });
    }
    return repository;
  });

  return RiparianCli.of({ policy, resolveHost, listRepositories, createRepository, resolveTenant });
});

export const layer = Layer.effect(RiparianCli, make);
