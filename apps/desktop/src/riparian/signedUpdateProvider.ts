// @effect-diagnostics nodeBuiltinImport:off -- electron-updater providers speak Node's HTTP types.
import type * as NodeHttp from "node:http";

import type { RiparianEdition } from "@t3tools/shared/riparianEdition";
import { isAllowedUpdateFeedUrl } from "@t3tools/shared/riparianUpdateFeed";
import {
  MAX_MANIFEST_BYTES,
  MAX_SIGNATURE_BYTES,
  readSignedUpdateManifest,
  type SignedUpdateInfo,
  type UpdatePublicKey,
} from "@t3tools/shared/riparianUpdateSignature";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";

export const DEFAULT_FETCH_TIMEOUT_MS = 60_000;

type UpdaterCancellationToken = Parameters<GenericProvider["httpRequest"]>[2];
type GenericConfiguration = ConstructorParameters<typeof GenericProvider>[0];

export interface SignedUpdateProviderOptions {
  readonly provider: "custom";
  /** The channel folder holding `latest*.yml`; every request must stay inside it. */
  readonly url: string;
  readonly updateProvider: typeof SignedGenericProvider;
  readonly edition: RiparianEdition;
  /** The track the manifest must offer: `latest` is Stable. */
  readonly expectedChannel: "latest" | "nightly";
  readonly updatePublicKeys: ReadonlyArray<UpdatePublicKey>;
  /** False once the app has moved to another feed, so a late response is dropped. */
  readonly isFeedCurrent?: () => boolean;
  readonly getAbortSignal?: () => AbortSignal | null;
  readonly timeout?: number;
  readonly [key: string]: unknown;
}

/** A verified manifest's offer, as electron-updater sees it, plus Riparian's signed metadata. */
export type SignedUpdateOffer = UpdateInfo & { readonly databaseMigration?: number };

const codedError = (message: string, code: string) => Object.assign(new Error(message), { code });

const httpStatusError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { code: `HTTP_ERROR_${statusCode}`, statusCode });

const statusOf = (error: unknown) =>
  typeof error === "object" && error !== null && "statusCode" in error
    ? (error as { readonly statusCode: unknown }).statusCode
    : undefined;

/** The manifest name, the last path segment, refusing encoded separators and line breaks. */
export function channelFileNameFromUrl(url: URL): string {
  const segment = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw codedError(
      `Invalid update manifest path ${url.pathname}.`,
      "ERR_UPDATER_INVALID_UPDATE_INFO",
    );
  }
  if (!decoded || /[\r\n/\\\u0000]/u.test(decoded)) {
    throw codedError(
      `Invalid update manifest name in ${url.pathname}.`,
      "ERR_UPDATER_INVALID_UPDATE_INFO",
    );
  }
  return decoded;
}

export const signatureUrlFor = (manifestUrl: URL) => {
  const url = new URL(manifestUrl.href);
  url.pathname = `${url.pathname}.sig`;
  return url;
};

/** Only the executor's standard headers travel: no client identifier, token or telemetry. */
function requestOptionsFor(url: URL, timeout: number): NodeHttp.RequestOptions {
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    ...(url.port ? { port: url.port } : {}),
    path: `${url.pathname}${url.search}`,
    method: "GET",
    headers: { "User-Agent": "electron-builder", "Cache-Control": "no-cache" },
    timeout,
  };
}

/**
 * electron-updater's generic provider over a Riparian feed. It fetches `<channelFile>` and its
 * `.sig` as bounded raw bytes through the updater's own origin-locked session, keeps every request
 * and redirect inside the feed folder, and verifies the edition-bound Ed25519 signature before the
 * manifest is decoded or parsed.
 */
export class SignedGenericProvider extends GenericProvider {
  private readonly feedUrl: string;
  private readonly edition: RiparianEdition;
  private readonly expectedChannel: "latest" | "nightly";
  private readonly updatePublicKeys: ReadonlyArray<UpdatePublicKey>;
  private readonly isFeedCurrent: () => boolean;
  private readonly getAbortSignal: () => AbortSignal | null;
  private readonly requestTimeoutMs: number;
  private verifiedInfo: SignedUpdateInfo | null = null;

  constructor(
    configuration: Record<string, unknown>,
    updater: AppUpdater,
    runtimeOptions: ProviderRuntimeOptions,
  ) {
    super(
      { ...configuration, provider: "generic" } as unknown as GenericConfiguration,
      updater,
      runtimeOptions,
    );
    const options = configuration as Partial<SignedUpdateProviderOptions>;
    this.feedUrl = typeof options.url === "string" ? options.url : "";
    this.edition = options.edition === "onprem" ? "onprem" : "cloud";
    this.expectedChannel = options.expectedChannel === "nightly" ? "nightly" : "latest";
    this.updatePublicKeys = Array.isArray(options.updatePublicKeys) ? options.updatePublicKeys : [];
    this.isFeedCurrent =
      typeof options.isFeedCurrent === "function" ? options.isFeedCurrent : () => true;
    this.getAbortSignal =
      typeof options.getAbortSignal === "function" ? options.getAbortSignal : () => null;
    this.requestTimeoutMs =
      typeof options.timeout === "number" && options.timeout > 0
        ? options.timeout
        : DEFAULT_FETCH_TIMEOUT_MS;
  }

  override async getLatestVersion(): Promise<SignedUpdateOffer> {
    this.assertCanVerify();
    this.assertFeedCurrent();
    this.verifiedInfo = null;
    const info = await super.getLatestVersion();
    this.assertFeedCurrent();
    const verified = this.verifiedInfo as SignedUpdateInfo | null;
    if (verified === null || verified.version !== info.version) {
      throw codedError(
        "The update manifest changed between verification and parsing.",
        "ERR_UPDATER_INVALID_UPDATE_INFO",
      );
    }
    return verified.databaseMigration === undefined
      ? info
      : { ...info, databaseMigration: verified.databaseMigration };
  }

  protected override async httpRequest(
    url: URL,
    _headers?: NodeHttp.OutgoingHttpHeaders | null,
    cancellationToken?: UpdaterCancellationToken,
  ): Promise<string | null> {
    this.assertCanVerify();
    const abortSignal = this.getAbortSignal();
    this.assertLive(abortSignal, cancellationToken);
    const channelFile = channelFileNameFromUrl(url);

    let rawManifest: Buffer;
    try {
      rawManifest = await this.fetchBytes(url, abortSignal, cancellationToken, MAX_MANIFEST_BYTES);
    } catch (error) {
      if (statusOf(error) === 404) {
        throw codedError(
          `Cannot find channel "${channelFile}" update info: ${error instanceof Error ? error.message : String(error)}`,
          "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
        );
      }
      throw error;
    }
    this.assertLive(abortSignal, cancellationToken);

    let rawSignature: Buffer;
    try {
      rawSignature = await this.fetchBytes(
        signatureUrlFor(url),
        abortSignal,
        cancellationToken,
        MAX_SIGNATURE_BYTES,
      );
    } catch (error) {
      const status = statusOf(error);
      if (typeof status === "number") {
        throw codedError(
          `${channelFile}.sig is missing or unreadable (HTTP ${status}).`,
          "ERR_UPDATER_SIGNATURE_MISSING",
        );
      }
      throw error;
    }
    this.assertLive(abortSignal, cancellationToken);

    // Verifies the raw bytes first, then parses them strictly and checks edition and track.
    try {
      this.verifiedInfo = readSignedUpdateManifest({
        edition: this.edition,
        channelFile,
        expectedChannel: this.expectedChannel,
        rawManifest,
        rawSignature,
        trustedKeys: this.updatePublicKeys,
      });
    } catch (error) {
      throw codedError(
        error instanceof Error ? error.message : String(error),
        "ERR_UPDATER_INVALID_SIGNATURE",
      );
    }
    return rawManifest.toString("utf8");
  }

  private assertCanVerify() {
    if (this.updatePublicKeys.length === 0) {
      throw codedError(
        "This build has no update signing key, so it can't verify updates.",
        "ERR_UPDATER_NO_SIGNING_KEYS",
      );
    }
  }

  private assertFeedCurrent() {
    if (!this.isFeedCurrent()) {
      throw codedError("The update feed changed while checking.", "ERR_UPDATER_FEED_CHANGED");
    }
  }

  private assertLive(abortSignal: AbortSignal | null, token: UpdaterCancellationToken) {
    this.assertFeedCurrent();
    if (abortSignal?.aborted || token?.cancelled) {
      throw codedError("The update check was cancelled.", "ERR_UPDATER_CANCELLED");
    }
  }

  private fetchBytes(
    url: URL,
    abortSignal: AbortSignal | null,
    token: UpdaterCancellationToken,
    maxBytes: number,
  ): Promise<Buffer> {
    const run = (onTokenCancel?: (handler: () => void) => void) =>
      this.fetchOnce(url, abortSignal, onTokenCancel, maxBytes, 0);
    return token
      ? token.createPromise<Buffer>((resolve, reject, onCancel) => {
          run(onCancel).then(resolve, reject);
        })
      : run();
  }

  private fetchOnce(
    url: URL,
    abortSignal: AbortSignal | null,
    onTokenCancel: ((handler: () => void) => void) | undefined,
    maxBytes: number,
    redirectCount: number,
  ): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      if (!isAllowedUpdateFeedUrl(url.href, this.feedUrl)) {
        reject(
          codedError(
            `Refusing an update request outside the feed: ${url.origin}${url.pathname}`,
            "ERR_UPDATER_OFF_FEED",
          ),
        );
        return;
      }
      if (abortSignal?.aborted) {
        reject(codedError("The update check was cancelled.", "ERR_UPDATER_CANCELLED"));
        return;
      }
      const executor = this.executor as unknown as {
        maxRedirects: number;
        createRequest(
          options: NodeHttp.RequestOptions,
          callback: (response: NodeHttp.IncomingMessage) => void,
        ): NodeHttp.ClientRequest;
      };
      let settled = false;
      let redirecting = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let request: NodeHttp.ClientRequest | null = null;
      let response: NodeHttp.IncomingMessage | null = null;
      const close = () => {
        response?.destroy?.();
        request?.abort();
      };
      const finish = (error: unknown, value?: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener("abort", onAbort);
        if (error === null && value !== undefined) resolve(value);
        else reject(error instanceof Error ? error : new Error(String(error)));
      };
      const onAbort = () => {
        finish(codedError("The update check was cancelled.", "ERR_UPDATER_CANCELLED"));
        close();
      };
      const follow = (next: URL) => {
        redirecting = true;
        close();
        if (redirectCount >= executor.maxRedirects) {
          finish(codedError("Too many redirects.", "ERR_UPDATER_TOO_MANY_REDIRECTS"));
          return;
        }
        this.fetchOnce(next, abortSignal, onTokenCancel, maxBytes, redirectCount + 1).then(
          (value) => finish(null, value),
          (error) => finish(error),
        );
      };
      const options = requestOptionsFor(url, this.requestTimeoutMs);
      try {
        request = executor.createRequest(options, (incoming) => {
          response = incoming;
          incoming.on("error", (error) => {
            if (!redirecting) finish(error);
          });
          const status = incoming.statusCode ?? 0;
          const location = incoming.headers.location;
          if (status >= 300 && status < 400 && typeof location === "string") {
            follow(new URL(location, url));
            return;
          }
          if (status < 200 || status >= 300) {
            finish(httpStatusError(status, `${status} ${incoming.statusMessage ?? ""}`.trim()));
            close();
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          incoming.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            total += bytes.length;
            if (total > maxBytes) {
              finish(
                codedError(
                  `${url.pathname} exceeds ${maxBytes} bytes.`,
                  "ERR_UPDATER_RESPONSE_TOO_LARGE",
                ),
              );
              close();
              return;
            }
            chunks.push(bytes);
          });
          incoming.on("end", () => finish(null, Buffer.concat(chunks, total)));
        });
      } catch (error) {
        finish(error);
        return;
      }
      // Electron's net module reports a redirect as an event, and follows it unless aborted.
      request.on("redirect", (_status: number, _method: string, location: string) =>
        follow(new URL(location, url)),
      );
      request.on("error", (error) => {
        if (!redirecting) finish(error);
      });
      // @effect-diagnostics-next-line globalTimers:off -- electron-updater providers are promise-based.
      timer = setTimeout(() => {
        finish(codedError(`Request timed out for ${url.pathname}.`, "ERR_UPDATER_TIMEOUT"));
        close();
      }, this.requestTimeoutMs);
      abortSignal?.addEventListener("abort", onAbort, { once: true });
      onTokenCancel?.(() => {
        finish(codedError("The update check was cancelled.", "ERR_UPDATER_CANCELLED"));
        close();
      });
      request.end();
    });
  }
}
