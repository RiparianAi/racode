import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  CLI_RELEASE_CHECKSUMS_SIG_FILE,
  cliReleaseChannelOf,
  releaseAssetUrl,
} from "@t3tools/shared/cliRelease";
import {
  isRiparianOnPremEdition,
  normalizeRiparianServerUrl,
  type RiparianEdition,
} from "@t3tools/shared/riparianEdition";
import {
  isAllowedUpdateFeedUrl,
  resolveRiparianCliFeedUrl,
  RIPARIAN_T3CODE_RELEASES_PATH,
} from "@t3tools/shared/riparianUpdateFeed";
import {
  MAX_CHECKSUMS_BYTES,
  MAX_SIGNATURE_BYTES,
  parseReleasePublicKeyList,
  readVerifiedChecksums,
  type ReleasePublicKey,
} from "@t3tools/shared/riparianUpdateSignature";

import { effectiveOnPremEnv, readServiceEnvOnPremEntries } from "../cloud/riparianCliAuth.ts";

declare const __T3CODE_BUILD_RIPARIAN_EDITION__: string | undefined;
declare const __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__: string | undefined;
declare const __T3CODE_BUILD_RIPARIAN_UPDATE_ALLOW_NIGHTLY__: boolean | undefined;
declare const __T3CODE_BUILD_RIPARIAN_RELEASE_PUBLIC_KEYS__: ReadonlyArray<string> | undefined;

type Environment = Readonly<Record<string, string | undefined>>;

export interface RiparianServerUpdateBuild {
  /** The edition this `t3` was built as; `cloud` for unbuilt (test) runs. */
  readonly edition: RiparianEdition;
  /** The Cloud feed root, before its channel folder. Empty on On-Prem. */
  readonly feedUrl: string;
  readonly allowNightly: boolean;
  readonly releasePublicKeys: ReadonlyArray<ReleasePublicKey>;
}

const bakedReleaseKeys = (): ReadonlyArray<ReleasePublicKey> => {
  if (typeof __T3CODE_BUILD_RIPARIAN_RELEASE_PUBLIC_KEYS__ === "undefined") return [];
  try {
    return parseReleasePublicKeyList(__T3CODE_BUILD_RIPARIAN_RELEASE_PUBLIC_KEYS__);
  } catch {
    return [];
  }
};

/** The update feed and keys baked into this build, as a reference tests can replace. */
export const RiparianServerUpdateBuild = Context.Reference<RiparianServerUpdateBuild>(
  "@t3tools/server/riparian/RiparianServerUpdateBuild",
  {
    defaultValue: () => ({
      edition:
        typeof __T3CODE_BUILD_RIPARIAN_EDITION__ !== "undefined" &&
        __T3CODE_BUILD_RIPARIAN_EDITION__ === "onprem"
          ? "onprem"
          : "cloud",
      feedUrl:
        typeof __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__ === "undefined"
          ? ""
          : __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__,
      allowNightly:
        typeof __T3CODE_BUILD_RIPARIAN_UPDATE_ALLOW_NIGHTLY__ === "undefined"
          ? true
          : __T3CODE_BUILD_RIPARIAN_UPDATE_ALLOW_NIGHTLY__,
      releasePublicKeys: bakedReleaseKeys(),
    }),
  },
);

export class RiparianReleaseError extends Schema.TaggedError<RiparianReleaseError>()(
  "RiparianReleaseError",
  {
    reason: Schema.String,
    /** Whether fetching failed, or what was fetched didn't verify. */
    stage: Schema.optional(Schema.Literals(["download", "verify"])),
    httpStatus: Schema.optional(Schema.Number),
    downloadHost: Schema.optional(Schema.String),
    transient: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const isRiparianReleaseError = Schema.is(RiparianReleaseError);

/** service.env's On-Prem settings under `baseDir`; an unreadable file counts as none. */
export const readOnPremServiceEnv = (baseDir: string) =>
  Effect.sync((): Environment => {
    try {
      return readServiceEnvOnPremEntries(baseDir);
    } catch {
      return {};
    }
  });

/** The edition in effect: an On-Prem build, shell or service.env stays On-Prem. */
export const effectiveServerEdition = (
  build: Pick<RiparianServerUpdateBuild, "edition">,
  env: Environment,
  serviceEnv: Environment,
): RiparianEdition =>
  isRiparianOnPremEdition(env, build.edition) || isRiparianOnPremEdition(serviceEnv)
    ? "onprem"
    : "cloud";

/** The configured On-Prem Riparian server: the shell's, then service.env's, then the build's. */
const effectiveRiparianServerUrl = (env: Environment, serviceEnv: Environment) => {
  const raw =
    env.RIPARIAN_SERVER_URL?.trim() ||
    serviceEnv.RIPARIAN_SERVER_URL?.trim() ||
    effectiveOnPremEnv(env, serviceEnv).RIPARIAN_AUTH_BASE_URL;
  return raw ? normalizeRiparianServerUrl(raw) : null;
};

/**
 * The channel folder `t3` updates and installs runtimes from. On-Prem resolves only its
 * configured server's feed, so an unconfigured On-Prem host fails here, before any request.
 */
export function resolveServerRiparianUpdateFeed(input: {
  readonly env: Environment;
  readonly serviceEnv?: Environment;
  readonly channel: string;
  readonly mirrorFeedUrl?: string | undefined;
  readonly build: RiparianServerUpdateBuild;
}): Effect.Effect<string, RiparianReleaseError> {
  return Effect.try({
    try: () => {
      const serviceEnv = input.serviceEnv ?? {};
      const edition = effectiveServerEdition(input.build, input.env, serviceEnv);
      return resolveRiparianCliFeedUrl({
        edition,
        channel: input.channel,
        allowNightly: input.build.allowNightly,
        env: {
          T3CODE_RELEASE_BASE_URL:
            input.env.T3CODE_RELEASE_BASE_URL ?? serviceEnv.T3CODE_RELEASE_BASE_URL,
        },
        serverUrl: edition === "onprem" ? effectiveRiparianServerUrl(input.env, serviceEnv) : null,
        bakedFeedUrl: input.build.feedUrl,
        mirrorFeedUrl: input.mirrorFeedUrl,
      });
    },
    catch: (cause) =>
      new RiparianReleaseError({
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

export interface RuntimeReleaseSource {
  readonly releaseFeedUrl: string | null;
  readonly releaseUnavailableReason?: string;
  readonly releasePublicKeys: ReadonlyArray<ReleasePublicKey>;
  readonly edition: RiparianEdition;
}

/** Where a pinned runtime of `version` comes from, or why it can't be downloaded. */
export const resolveRuntimeReleaseSource = (input: {
  readonly env: Environment;
  readonly serviceEnv?: Environment;
  readonly version: string;
  readonly mirrorFeedUrl?: string | undefined;
  readonly build: RiparianServerUpdateBuild;
}): Effect.Effect<RuntimeReleaseSource> =>
  resolveServerRiparianUpdateFeed({
    env: input.env,
    ...(input.serviceEnv === undefined ? {} : { serviceEnv: input.serviceEnv }),
    channel: cliReleaseChannelOf(input.version),
    mirrorFeedUrl: input.mirrorFeedUrl,
    build: input.build,
  }).pipe(
    Effect.map(
      (
        releaseFeedUrl,
      ): Pick<RuntimeReleaseSource, "releaseFeedUrl" | "releaseUnavailableReason"> => ({
        releaseFeedUrl,
      }),
    ),
    Effect.catch((error) =>
      Effect.succeed({ releaseFeedUrl: null, releaseUnavailableReason: error.reason }),
    ),
    Effect.map((feed) => ({
      ...feed,
      releasePublicKeys: input.build.releasePublicKeys,
      edition: effectiveServerEdition(input.build, input.env, input.serviceEnv ?? {}),
    })),
  );

/** The install script a host reaches by hand when it can't update itself. */
export const riparianInstallScriptUrl = (input: {
  readonly env: Environment;
  readonly serviceEnv?: Environment;
  readonly build: RiparianServerUpdateBuild;
}): string | null => {
  const serviceEnv = input.serviceEnv ?? {};
  if (effectiveServerEdition(input.build, input.env, serviceEnv) === "onprem") {
    const server = effectiveRiparianServerUrl(input.env, serviceEnv);
    return server === null ? null : `${server}${RIPARIAN_T3CODE_RELEASES_PATH}/install.sh`;
  }
  const root = input.build.feedUrl.replace(/\/+$/u, "");
  return root ? `${root}/install.sh` : null;
};

const FEED_FILE_TIMEOUT = Duration.minutes(1);
// A feed's CDN can answer 5xx during an incident; a retry usually lands.
const FEED_FILE_RETRY = { times: 3, schedule: Schedule.exponential("2 seconds") } as const;

/** Fetches one feed file as bounded raw bytes, never following a redirect off the feed. */
export const fetchFeedFile = Effect.fn("riparian.update_feed.fetch_file")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly feedUrl: string;
  readonly fileName: string;
  readonly maxBytes: number;
}) {
  const url = releaseAssetUrl(input.feedUrl, input.fileName);
  if (!isAllowedUpdateFeedUrl(url, input.feedUrl)) {
    return yield* new RiparianReleaseError({
      reason: `${input.fileName} is outside the feed.`,
      stage: "download",
    });
  }
  const attempt = Effect.gen(function* () {
    const response = yield* input.httpClient.execute(HttpClientRequest.get(url)).pipe(
      // "manual" hands back the 3xx unfollowed, so it fails below once, without a retry.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.mapError(
        (cause) =>
          new RiparianReleaseError({
            reason: `Could not download ${input.fileName}.`,
            stage: "download",
            transient: true,
            cause,
          }),
      ),
    );
    const status = response.status;
    if (status < 200 || status >= 300) {
      return yield* new RiparianReleaseError({
        reason:
          status >= 300 && status < 400
            ? `The update feed redirected ${input.fileName}, which RA Code never follows.`
            : `Could not download ${input.fileName} (HTTP ${status}).`,
        stage: "download",
        httpStatus: status,
        downloadHost: URL.parse(response.request.url)?.host,
        transient: status >= 500 || status === 429 || status === 408,
      });
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    yield* response.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.byteLength;
        if (total > input.maxBytes) {
          return Effect.fail(
            new RiparianReleaseError({
              reason: `${input.fileName} exceeds ${input.maxBytes} bytes.`,
              stage: "verify",
            }),
          );
        }
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.mapError((cause) =>
        isRiparianReleaseError(cause)
          ? cause
          : new RiparianReleaseError({
              reason: `Could not read ${input.fileName}.`,
              stage: "download",
              transient: true,
              cause,
            }),
      ),
    );
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }).pipe(
    Effect.timeoutOrElse({
      duration: FEED_FILE_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new RiparianReleaseError({
            reason: `Timed out downloading ${input.fileName}.`,
            stage: "download",
            transient: true,
          }),
        ),
    }),
  );
  return yield* attempt.pipe(
    Effect.retry({ ...FEED_FILE_RETRY, while: (error) => error.transient === true }),
  );
});

/**
 * The feed's `SHA256SUMS`, trusted only once a baked release key verifies `SHA256SUMS.sig` over
 * its raw bytes. No key, a missing signature or a bad one fails before anything is parsed.
 */
export const fetchVerifiedRiparianChecksums = Effect.fn("riparian.update_feed.verified_checksums")(
  function* (input: {
    readonly httpClient: HttpClient.HttpClient;
    readonly feedUrl: string;
    readonly publicKeys: ReadonlyArray<ReleasePublicKey>;
  }) {
    if (input.publicKeys.length === 0) {
      return yield* new RiparianReleaseError({
        reason: "This t3 has no release signing key, so it can't verify updates.",
        stage: "verify",
      });
    }
    const rawChecksums = yield* fetchFeedFile({
      ...input,
      fileName: "SHA256SUMS",
      maxBytes: MAX_CHECKSUMS_BYTES,
    });
    const rawSignature = yield* fetchFeedFile({
      ...input,
      fileName: CLI_RELEASE_CHECKSUMS_SIG_FILE,
      maxBytes: MAX_SIGNATURE_BYTES,
    });
    return yield* Effect.try({
      try: () =>
        readVerifiedChecksums({ rawChecksums, rawSignature, trustedKeys: input.publicKeys }),
      catch: (cause) =>
        new RiparianReleaseError({
          reason: cause instanceof Error ? cause.message : String(cause),
          stage: "verify",
        }),
    });
  },
);

const EDITION_STAMPS = ["riparian-edition.json", "client/riparian-edition.json"] as const;
const decodeEditionStamp = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ edition: Schema.String })),
);

/**
 * Both of a runtime's edition stamps, the executable's and its web client's, must name the
 * expected edition before the runtime runs or is reused.
 */
export const verifyRiparianRuntimeEdition = Effect.fn("riparian.update_feed.verify_edition")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly runtimeDir: string;
    readonly expectedEdition: RiparianEdition;
  }) {
    for (const stamp of EDITION_STAMPS) {
      const text = yield* input.fs
        .readFileString(input.path.join(input.runtimeDir, ...stamp.split("/")))
        .pipe(Effect.orElseSucceed(() => undefined));
      const edition =
        text === undefined ? undefined : Option.getOrUndefined(decodeEditionStamp(text))?.edition;
      if (edition !== input.expectedEdition) {
        return yield* new RiparianReleaseError({
          reason:
            text === undefined
              ? `The t3 runtime has no ${stamp}, so it is not an RA Code ${input.expectedEdition} build.`
              : `The t3 runtime's ${stamp} does not name the RA Code ${input.expectedEdition} edition.`,
        });
      }
    }
  },
);
