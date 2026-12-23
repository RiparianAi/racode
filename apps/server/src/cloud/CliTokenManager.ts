// oxlint-disable effecttsgo/node-builtin-import -- The CLI loopback OAuth callback is a Node HTTP boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Terminal from "effect/Terminal";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { buildConnectAuthorizeRequestUrl } from "@t3tools/shared/connectAuth";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import {
  cliOAuthConfig,
  cloudCliOAuthConfig,
  hostedAppUrlConfig,
  onPremEnvConfig,
  optionalCliOAuthConfig,
  optionalRelayUrlConfig,
  relayUrlConfig,
  type CliOAuthConfig,
  type CloudCliOAuthConfig,
} from "./publicConfig.ts";
import { renderLoopbackAuthorizationCompleteHtml } from "./cliAuthHtml.ts";
import {
  isRiparianAuthMode,
  isVerificationUriOnOrigin,
  type RiparianCliAuthConfig,
} from "./riparianCliAuth.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

const CLOUD_CLI_OAUTH_TOKEN_SECRET = "cloud-cli-oauth-token";
// One credential per Riparian server and relay, so switching installs never sends a token elsewhere.
const RIPARIAN_CLI_TOKEN_SECRET_PREFIX = "riparian-cli-oauth-token-";
const RIPARIAN_CLI_TOKEN_LOCK = "riparian-cli-oauth-token";
const RIPARIAN_LOGOUT_TIMEOUT = Duration.seconds(5);
const CLOUD_CLI_OAUTH_CALLBACK_TIMEOUT = Duration.minutes(10);
const CLOUD_CLI_OAUTH_REFRESH_EARLY_MS = Duration.toMillis(Duration.minutes(5));
const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
// RFC 8628 defaults, used only when Clerk omits the field.
const DEVICE_AUTHORIZATION_DEFAULT_INTERVAL = Duration.seconds(5);
// RFC 8628 §3.5: a slow_down response means "add 5 seconds to the interval".
const DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT = Duration.seconds(5);
// A stalled OAuth request holds the semaphore and blocks all credential calls.
const OAUTH_REQUEST_TIMEOUT = Duration.seconds(10);
const boldTerminalText = (value: string): string => `\u001b[1m${value}\u001b[22m`;

function formatLoopbackAuthorizationPrompt(authorizationUrl: string): string {
  return [
    "Open this URL to authorize T3 Connect:",
    `  ${authorizationUrl}`,
    "",
    `Press ${boldTerminalText("Enter")} to open it in your browser.`,
    `No browser on this device? Press ${boldTerminalText("H")} to switch to headless mode.`,
  ].join("\n");
}

export type LoopbackAuthorizationResult =
  | { readonly _tag: "AuthorizationCode"; readonly code: string }
  | { readonly _tag: "HeadlessRequested" };

const readLoopbackAuthorizationAction = Effect.fn(
  "cloud.cli_token.read_loopback_authorization_action",
)(function* (input: Queue.Dequeue<Terminal.UserInput, Cause.Done>) {
  while (true) {
    // oxlint-disable-next-line t3code/require-error-cause -- Queue's Done only says the input closed; the library QuitError takes no cause
    const event = yield* Queue.take(input).pipe(Effect.mapError(() => new Terminal.QuitError({})));
    const keyName = event.key.name.toLowerCase();
    if (!event.key.ctrl && !event.key.meta && keyName === "h") {
      return "headless" as const;
    }
    if (keyName === "enter" || keyName === "return") {
      return "open-browser" as const;
    }
  }
});

const waitForLoopbackAuthorization = Effect.fn("cloud.cli_token.wait_for_loopback_authorization")(
  function* <E, R>(input: {
    readonly authorizationUrl: string;
    readonly callback: Effect.Effect<string, E, R>;
    readonly terminal: Terminal.Terminal;
    readonly launchBrowser: (
      url: string,
    ) => Effect.Effect<void, ExternalLauncher.ExternalLauncherError>;
  }) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const terminalInput = yield* input.terminal.readInput;
        while (true) {
          const result = yield* Effect.raceFirst(
            input.callback.pipe(
              Effect.map((code): LoopbackAuthorizationResult => ({
                _tag: "AuthorizationCode",
                code,
              })),
            ),
            readLoopbackAuthorizationAction(terminalInput),
          );
          if (typeof result !== "string") {
            return result;
          }
          if (result === "headless") {
            return { _tag: "HeadlessRequested" } as const;
          }
          yield* input
            .launchBrowser(input.authorizationUrl)
            .pipe(
              Effect.catch(() =>
                Console.warn(
                  `Could not open a browser on this device. Open the URL above manually, or press ${boldTerminalText("H")} to switch to headless mode.`,
                ),
              ),
            );
        }
      }),
    );
  },
);

const PersistedToken = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAtEpochMs: Schema.Number,
  identity: Schema.optional(Schema.String),
  // The server a Riparian credential belongs to; absent on Clerk credentials.
  provider: Schema.optional(Schema.Literals(["clerk", "riparian"])),
  authOrigin: Schema.optional(Schema.String),
  relayOrigin: Schema.optional(Schema.String),
});
export type PersistedToken = typeof PersistedToken.Type;

const PersistedTokenJson = Schema.fromJsonString(PersistedToken);
const decodePersistedToken = Schema.decodeUnknownEffect(PersistedTokenJson);
const encodePersistedToken = Schema.encodeEffect(PersistedTokenJson);

const OAuthTokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  id_token: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  token_type: Schema.String,
});

const OAuthErrorResponse = Schema.Struct({
  error: Schema.String,
  error_description: Schema.optional(Schema.String),
});
const OAuthRefreshErrorCode = Schema.Literals([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_request",
  "invalid_scope",
  "access_denied",
]);
const decodeOAuthRefreshErrorResponse = Schema.decodeUnknownOption(
  Schema.Struct({ error: OAuthRefreshErrorCode }),
);

const isPermanentRefreshStatus = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

const RiparianTokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
  token_type: Schema.String,
  id_token: Schema.optional(Schema.String),
  user: Schema.optional(
    Schema.Struct({ id: Schema.optional(Schema.String), email: Schema.optional(Schema.String) }),
  ),
});

const DeviceAuthorizationResponse = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  interval: Schema.optional(Schema.Number),
});

const OidcIdentityClaimsJson = Schema.fromJsonString(
  Schema.Struct({
    email: Schema.optional(Schema.String),
    preferred_username: Schema.optional(Schema.String),
    sub: Schema.optional(Schema.String),
  }),
);
const decodeOidcIdentityClaimsJson = Schema.decodeUnknownOption(OidcIdentityClaimsJson);

function idTokenIdentity(idToken: string | undefined): string | null {
  if (!idToken) return null;
  const payload = idToken.split(".")[1];
  if (!payload) return null;
  const decoded = Base64Url.decodeString(payload);
  if (decoded._tag !== "Success") return null;
  const claims = decodeOidcIdentityClaimsJson(decoded.success);
  if (Option.isNone(claims)) return null;
  for (const value of [claims.value.email, claims.value.preferred_username, claims.value.sub]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

export class CloudCliCredentialRemovalError extends Schema.TaggedError<CloudCliCredentialRemovalError>()(
  "CloudCliCredentialRemovalError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not remove the stored T3 Connect CLI credential.";
  }
}

export class CloudCliCredentialRefreshError extends Schema.TaggedError<CloudCliCredentialRefreshError>()(
  "CloudCliCredentialRefreshError",
  {
    cause: Schema.Defect(),
    status: Schema.optional(Schema.Number),
    oauthErrorCode: Schema.optional(OAuthRefreshErrorCode),
  },
) {
  get requiresLogin(): boolean {
    return this.status !== undefined && isPermanentRefreshStatus(this.status);
  }

  override get message(): string {
    return this.requiresLogin
      ? `Could not refresh the T3 Connect CLI credential${
          this.oauthErrorCode === undefined ? "" : ` (OAuth error: ${this.oauthErrorCode})`
        }. Run \`t3 connect login\` to authorize again.`
      : "Could not refresh the T3 Connect CLI credential.";
  }
}

export const isCloudCliCredentialRefreshError = Schema.is(CloudCliCredentialRefreshError);

export class CloudCliCredentialReadError extends Schema.TaggedError<CloudCliCredentialReadError>()(
  "CloudCliCredentialReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the stored T3 Connect CLI credential.";
  }
}

export class CloudCliAuthorizationError extends Schema.TaggedError<CloudCliAuthorizationError>()(
  "CloudCliAuthorizationError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not authorize the T3 Connect CLI.";
  }
}

export class CloudCliAuthorizationTimeoutError extends Schema.TaggedError<CloudCliAuthorizationTimeoutError>()(
  "CloudCliAuthorizationTimeoutError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Timed out waiting for T3 Connect authorization.";
  }
}

export class CloudCliAuthorizationDeniedError extends Schema.TaggedError<CloudCliAuthorizationDeniedError>()(
  "CloudCliAuthorizationDeniedError",
  {},
) {
  override get message(): string {
    return "T3 Connect authorization was denied in the browser.";
  }
}

export const CloudCliTokenManagerError = Schema.Union([
  CloudCliCredentialRemovalError,
  CloudCliCredentialRefreshError,
  CloudCliCredentialReadError,
  CloudCliAuthorizationError,
  CloudCliAuthorizationTimeoutError,
  CloudCliAuthorizationDeniedError,
]);
export type CloudCliTokenManagerError = typeof CloudCliTokenManagerError.Type;
export const isCloudCliTokenManagerError = Schema.is(CloudCliTokenManagerError);

export class CloudCliTokenManager extends Context.Service<
  CloudCliTokenManager,
  {
    readonly get: Effect.Effect<
      | { readonly _tag: "Authorized"; readonly token: PersistedToken }
      | { readonly _tag: "HeadlessRequested" },
      CloudCliTokenManagerError | Terminal.QuitError
    >;
    readonly getExisting: Effect.Effect<Option.Option<PersistedToken>, CloudCliTokenManagerError>;
    readonly hasCredential: Effect.Effect<boolean, CloudCliTokenManagerError>;
    readonly store: (token: PersistedToken) => Effect.Effect<void, CloudCliTokenManagerError>;
    /** `unconfigured` when On-Prem URLs are missing, so a saved sign-in could not be located. */
    readonly clear: Effect.Effect<"cleared" | "unconfigured", CloudCliTokenManagerError>;
  }
>()("t3/cloud/CliTokenManager/CloudCliTokenManager") {}

function stringToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bytesToString(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

const readTokenResponse = Effect.fn("cloud.cli_token.read_token_response")(function* (
  response: HttpClientResponse.HttpClientResponse,
  params: Record<string, string>,
) {
  const body = yield* HttpClientResponse.schemaBodyJson(OAuthTokenResponse)(response);
  const now = yield* Clock.currentTimeMillis;
  const identity = idTokenIdentity(body.id_token);
  return {
    token: {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? params.refresh_token ?? "",
      expiresAtEpochMs: now + body.expires_in * 1_000,
      ...(identity === null ? {} : { identity }),
    } satisfies PersistedToken,
    identity,
  };
});

const readRiparianTokenResponse = Effect.fn("cloud.cli_token.read_riparian_token_response")(
  function* (response: HttpClientResponse.HttpClientResponse) {
    const body = yield* HttpClientResponse.schemaBodyJson(RiparianTokenResponse)(response);
    const now = yield* Clock.currentTimeMillis;
    const identity = body.user?.email || body.user?.id || idTokenIdentity(body.id_token);
    return {
      token: {
        accessToken: body.access_token,
        refreshToken: body.refresh_token,
        expiresAtEpochMs: now + body.expires_in * 1_000,
        ...(identity ? { identity } : {}),
      } satisfies PersistedToken,
      identity: identity || null,
    };
  },
);

/** Rotates a Riparian device refresh token. Its old value is spent once the server answers. */
const riparianRefresh = Effect.fn("cloud.cli_token.riparian_refresh")(function* (
  auth: RiparianCliAuthConfig,
  refreshToken: string,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* HttpClientRequest.post(auth.tokenEndpoint).pipe(
    HttpClientRequest.bodyJsonUnsafe({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: auth.clientId,
    }),
    httpClient.execute,
    Effect.timeout(OAUTH_REQUEST_TIMEOUT),
  );
  if (response.status >= 200 && response.status < 300) {
    return yield* readRiparianTokenResponse(response);
  }
  const body = yield* response.json.pipe(
    Effect.timeout(OAUTH_REQUEST_TIMEOUT),
    Effect.orElseSucceed(() => null),
  );
  const diagnostic = decodeOAuthRefreshErrorResponse(body);
  return yield* new CloudCliCredentialRefreshError({
    cause: `Riparian refresh answered HTTP ${response.status}`,
    status: response.status,
    ...(Option.isSome(diagnostic) ? { oauthErrorCode: diagnostic.value.error } : {}),
  });
});

const startRiparianDeviceAuthorization = Effect.fn(
  "cloud.cli_token.start_riparian_device_authorization",
)(function* (auth: RiparianCliAuthConfig) {
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const authorization = yield* HttpClientRequest.post(auth.deviceAuthorizationEndpoint).pipe(
    HttpClientRequest.bodyJsonUnsafe({ client_id: auth.clientId }),
    httpClient.execute,
    Effect.flatMap(HttpClientResponse.schemaBodyJson(DeviceAuthorizationResponse)),
    Effect.timeout(OAUTH_REQUEST_TIMEOUT),
  );
  // Never print or open an approval link on another server: that's how a phishing code would look.
  if (
    !isVerificationUriOnOrigin(authorization.verification_uri, auth.authOrigin) ||
    !isVerificationUriOnOrigin(authorization.verification_uri_complete, auth.authOrigin)
  ) {
    return yield* new CloudCliAuthorizationError({
      cause: `The Riparian server at ${auth.authOrigin} sent an approval link on another origin.`,
    });
  }
  return authorization;
});

/** Best-effort revocation of a Riparian refresh token at the server that issued it. */
const revokeRiparianRefreshToken = Effect.fn("cloud.cli_token.revoke_riparian_refresh_token")(
  function* (token: PersistedToken) {
    if (token.provider !== "riparian" || !token.authOrigin || !token.refreshToken) return;
    const httpClient = yield* HttpClient.HttpClient;
    yield* HttpClientRequest.post(`${token.authOrigin}/api/v1/auth/logout`).pipe(
      HttpClientRequest.bearerToken(token.refreshToken),
      httpClient.execute,
      Effect.flatMap((response) => response.text),
      Effect.timeout(RIPARIAN_LOGOUT_TIMEOUT),
      // Signing out locally never waits on, or fails with, the server.
      Effect.catchCause(() => Effect.void),
    );
  },
);

const exchangeToken = Effect.fn("cloud.cli_token.exchange")(function* (
  metadata: Pick<CloudCliOAuthConfig, "tokenEndpoint">,
  params: Record<string, string>,
) {
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const startedAt = yield* Clock.monotonicTimeNanos;
  return yield* HttpClientRequest.post(metadata.tokenEndpoint).pipe(
    HttpClientRequest.bodyUrlParams(params),
    httpClient.execute,
    Effect.flatMap((response) => readTokenResponse(response, params)),
    Effect.timeout(OAUTH_REQUEST_TIMEOUT),
    Effect.catchTags({
      // The enclosing operation owns the span for this inline handler.
      HttpClientError: Effect.fnUntraced(function* (cause) {
        const reason = cause.reason;
        if (
          params.grant_type !== "refresh_token" ||
          reason._tag !== "StatusCodeError" ||
          !isPermanentRefreshStatus(reason.response.status)
        ) {
          return yield* cause;
        }
        // Reading a rejection body shares the exchange budget without losing
        // the known status when the body stalls or cannot be decoded.
        const elapsed = Duration.toMillis(
          Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt),
        );
        const body = yield* reason.response.json.pipe(
          Effect.timeout(Math.max(0, Duration.toMillis(OAUTH_REQUEST_TIMEOUT) - elapsed)),
          Effect.mapError(
            (cause) =>
              new CloudCliCredentialRefreshError({
                status: reason.response.status,
                cause: new HttpClientError.HttpClientError({
                  reason: new HttpClientError.StatusCodeError({
                    request: reason.request,
                    response: reason.response,
                    cause,
                  }),
                }),
              }),
          ),
        );
        const diagnostic = decodeOAuthRefreshErrorResponse(body);
        return yield* new CloudCliCredentialRefreshError({
          cause,
          status: reason.response.status,
          ...(Option.isSome(diagnostic) ? { oauthErrorCode: diagnostic.value.error } : {}),
        });
      }),
    }),
  );
});

const makePkceRequest = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const verifier = Base64Url.encode(yield* random.randomBytes(32));
  const challenge = Base64Url.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
  );
  const state = Base64Url.encode(yield* random.randomBytes(16));
  return { verifier, challenge, state };
});

export interface DeviceAuthorizationPrompt {
  readonly verificationUri: string;
  readonly verificationUriComplete: string | undefined;
  readonly userCode: string;
  readonly expiresIn: Duration.Duration;
}

const isTransportError = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError";

const pollDeviceToken = Effect.fn("cloud.cli_token.poll_device_token")(function* (
  metadata: Pick<CloudCliOAuthConfig, "tokenEndpoint" | "clientId"> & {
    readonly provider?: CliOAuthConfig["provider"];
  },
  deviceCode: string,
  initialInterval: Duration.Duration,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const riparian = metadata.provider === "riparian";
  const params = {
    grant_type: DEVICE_CODE_GRANT_TYPE,
    device_code: deviceCode,
    client_id: metadata.clientId,
  };
  let interval = initialInterval;
  while (true) {
    yield* Effect.sleep(interval);
    const response = yield* HttpClientRequest.post(metadata.tokenEndpoint).pipe(
      riparian ? HttpClientRequest.bodyJsonUnsafe(params) : HttpClientRequest.bodyUrlParams(params),
      httpClient.execute,
      Effect.timeoutOption(OAUTH_REQUEST_TIMEOUT),
      Effect.catchIf(isTransportError, () => Effect.succeedNone),
    );
    // Retry transport errors, timeouts and 5xx while the device code is valid, backing off per RFC 8628 §3.5. Drain bodies to reuse connections.
    if (Option.isNone(response) || response.value.status >= 500) {
      if (Option.isSome(response)) yield* Effect.ignore(response.value.text);
      interval = Duration.sum(interval, DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT);
      continue;
    }
    if (response.value.status >= 200 && response.value.status < 300) {
      return riparian
        ? yield* readRiparianTokenResponse(response.value)
        : yield* readTokenResponse(response.value, params);
    }
    // Riparian rate limits polls per address; back off as for slow_down.
    if (riparian && response.value.status === 429) {
      yield* Effect.ignore(response.value.text);
      interval = Duration.sum(interval, DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT);
      continue;
    }
    const failure = yield* HttpClientResponse.schemaBodyJson(OAuthErrorResponse)(response.value);
    switch (failure.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        interval = Duration.sum(interval, DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT);
        continue;
      case "expired_token":
        return yield* new CloudCliAuthorizationTimeoutError({ cause: failure });
      case "access_denied":
        return yield* new CloudCliAuthorizationDeniedError();
      default:
        return yield* new CloudCliAuthorizationError({
          cause: failure.error_description ?? failure.error,
        });
    }
  }
});

export const deviceAuthorizationLogin = Effect.fn("cloud.cli_token.device_authorization_login")(
  function* <E, R>(showPrompt: (prompt: DeviceAuthorizationPrompt) => Effect.Effect<void, E, R>) {
    const metadata = yield* cliOAuthConfig;
    const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    const authorization =
      metadata.provider === "riparian"
        ? yield* startRiparianDeviceAuthorization(metadata)
        : yield* HttpClientRequest.post(metadata.deviceAuthorizationEndpoint).pipe(
            HttpClientRequest.bodyUrlParams({
              client_id: metadata.clientId,
              scope: metadata.scopes.join(" "),
            }),
            httpClient.execute,
            Effect.flatMap(HttpClientResponse.schemaBodyJson(DeviceAuthorizationResponse)),
            Effect.timeout(OAUTH_REQUEST_TIMEOUT),
          );
    const expiresIn = Duration.seconds(authorization.expires_in);
    const interval =
      authorization.interval === undefined
        ? DEVICE_AUTHORIZATION_DEFAULT_INTERVAL
        : Duration.seconds(authorization.interval);
    yield* showPrompt({
      verificationUri: authorization.verification_uri,
      verificationUriComplete: authorization.verification_uri_complete,
      userCode: authorization.user_code,
      expiresIn,
    });
    return yield* pollDeviceToken(metadata, authorization.device_code, interval).pipe(
      Effect.timeout(expiresIn),
      Effect.catchTags({
        TimeoutError: (cause) => Effect.fail(new CloudCliAuthorizationTimeoutError({ cause })),
      }),
    );
  },
);

interface CredentialBinding {
  readonly provider: CliOAuthConfig["provider"];
  readonly secretName: string;
  /** The Riparian server's endpoints; Clerk's are read only when a sign-in needs them. */
  readonly riparian?: RiparianCliAuthConfig;
  readonly authOrigin?: string;
  readonly relayOrigin?: string;
}

const clerkCredentialBinding: CredentialBinding = {
  provider: "clerk",
  secretName: CLOUD_CLI_OAUTH_TOKEN_SECRET,
};

function makeRiparianCredentialBinding(
  auth: RiparianCliAuthConfig,
  relayUrl: string,
): CredentialBinding {
  const relayOrigin = new URL(relayUrl).origin;
  const digest = NodeCrypto.createHash("sha256")
    .update(`${auth.authOrigin}\n${relayOrigin}`)
    .digest("hex")
    .slice(0, 24);
  return {
    provider: "riparian",
    secretName: `${RIPARIAN_CLI_TOKEN_SECRET_PREFIX}${digest}`,
    riparian: auth,
    authOrigin: auth.authOrigin,
    relayOrigin,
  };
}

/** Where the credential for the configured sign-in lives, and which server it belongs to. */
const resolveCredentialBinding = Effect.gen(function* () {
  if (!isRiparianAuthMode(yield* onPremEnvConfig)) return clerkCredentialBinding;
  const auth = yield* cliOAuthConfig;
  if (auth.provider !== "riparian") return clerkCredentialBinding;
  return makeRiparianCredentialBinding(auth, yield* relayUrlConfig);
});

/**
 * `None` when On-Prem has no auth or relay URL. One saved earlier with both URLs
 * set may still be on disk, but its name derives from them, so it can't be located.
 * An invalid URL fails, so a stored credential is never taken for absent.
 */
const resolveOptionalCredentialBinding = Effect.gen(function* () {
  if (!isRiparianAuthMode(yield* onPremEnvConfig)) return Option.some(clerkCredentialBinding);
  const auth = yield* optionalCliOAuthConfig;
  const relayUrl = yield* optionalRelayUrlConfig;
  if (Option.isNone(auth) || Option.isNone(relayUrl)) return Option.none<CredentialBinding>();
  return Option.some(
    auth.value.provider === "riparian"
      ? makeRiparianCredentialBinding(auth.value, relayUrl.value)
      : clerkCredentialBinding,
  );
});

const matchesBinding = (token: PersistedToken, binding: CredentialBinding): boolean =>
  binding.provider === "clerk"
    ? token.provider === undefined || token.provider === "clerk"
    : token.provider === "riparian" &&
      token.authOrigin === binding.authOrigin &&
      token.relayOrigin === binding.relayOrigin;

const bindToken = (token: PersistedToken, binding: CredentialBinding): PersistedToken =>
  binding.provider === "clerk"
    ? token
    : {
        ...token,
        provider: "riparian",
        ...(binding.authOrigin === undefined ? {} : { authOrigin: binding.authOrigin }),
        ...(binding.relayOrigin === undefined ? {} : { relayOrigin: binding.relayOrigin }),
      };

const formatRiparianDevicePrompt = (url: string, userCode: string, expiresIn: Duration.Duration) =>
  [
    "Sign in to your Riparian server. Open this URL on any device:",
    `  ${url}`,
    `Code: ${userCode}`,
    "",
    `Press ${boldTerminalText("Enter")} to open it in your browser. Expires in ${Math.max(
      1,
      Math.round(Duration.toMinutes(expiresIn)),
    )} min. Ctrl+C cancels.`,
  ].join("\n");

/** @public */
export const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const services = Context.make(SecureRandom.SecureRandom, random).pipe(
    Context.add(Digest.Digest, digest),
    Context.add(HttpClient.HttpClient, httpClient),
  );
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const terminal = yield* Terminal.Terminal;
  const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const semaphore = yield* Semaphore.make(1);
  const persist = Effect.fn("cloud.cli_token.persist")(function* (
    binding: CredentialBinding,
    token: PersistedToken,
  ) {
    const bound = bindToken(token, binding);
    const encoded = yield* encodePersistedToken(bound);
    yield* secrets.set(binding.secretName, stringToBytes(encoded));
    return bound;
  });

  const read = Effect.fn("cloud.cli_token.read")(function* (binding: CredentialBinding) {
    const encoded = yield* secrets.get(binding.secretName);
    if (Option.isNone(encoded)) return Option.none<PersistedToken>();
    const token = yield* decodePersistedToken(bytesToString(encoded.value));
    // A credential for another server is never sent, even if its file is here.
    return matchesBinding(token, binding) ? Option.some(token) : Option.none<PersistedToken>();
  });

  const isFresh = (token: PersistedToken, now: number) =>
    token.expiresAtEpochMs - CLOUD_CLI_OAUTH_REFRESH_EARLY_MS > now;

  const refresh = Effect.fn("cloud.cli_token.refresh")(function* (
    metadata: CloudCliOAuthConfig,
    token: PersistedToken,
  ) {
    const { token: refreshed } = yield* exchangeToken(metadata, {
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
      client_id: metadata.clientId,
    });
    return refreshed.identity === undefined && token.identity !== undefined
      ? { ...refreshed, identity: token.identity }
      : refreshed;
  });

  // The CLI and the background service share one single-use refresh token, so a
  // rotation holds a file lock, rereads under it, and recovers when a sibling won.
  const acquireRotationLock = Option.match(serverConfig, {
    onNone: () => Effect.succeed(() => {}),
    onSome: (config) =>
      Effect.tryPromise({
        try: () =>
          acquireServiceSelectionLock(NodePath.join(config.secretsDir, RIPARIAN_CLI_TOKEN_LOCK)),
        catch: (cause) => new CloudCliCredentialRefreshError({ cause }),
      }),
  });

  const refreshRiparian = Effect.fn("cloud.cli_token.refresh_riparian")(function* (
    binding: CredentialBinding,
    token: PersistedToken,
  ) {
    const auth = binding.riparian;
    if (auth === undefined) return token;
    const rotate = (current: PersistedToken) =>
      riparianRefresh(auth, current.refreshToken).pipe(
        Effect.map(({ token: next }) =>
          next.identity === undefined && current.identity !== undefined
            ? { ...next, identity: current.identity }
            : next,
        ),
      );
    return yield* Effect.acquireUseRelease(
      acquireRotationLock,
      () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const current = Option.getOrElse(yield* read(binding), () => token);
          if (isFresh(current, now)) return current;
          const refreshed = yield* rotate(current).pipe(
            Effect.catchIf(
              (error) =>
                isCloudCliCredentialRefreshError(error) && error.oauthErrorCode === "invalid_grant",
              (error) =>
                Effect.gen(function* () {
                  const reread = yield* read(binding);
                  if (Option.isNone(reread) || reread.value.refreshToken === current.refreshToken) {
                    return yield* error;
                  }
                  return isFresh(reread.value, yield* Clock.currentTimeMillis)
                    ? reread.value
                    : yield* rotate(reread.value);
                }),
            ),
          );
          return yield* persist(binding, refreshed);
        }),
      (release) => Effect.sync(() => release()),
    );
  });

  const removeCredential = Effect.fn("cloud.cli_token.remove")(function* () {
    const binding = yield* resolveOptionalCredentialBinding;
    if (Option.isNone(binding)) return "unconfigured" as const;
    if (binding.value.provider === "riparian") {
      const stored = yield* read(binding.value).pipe(
        Effect.orElseSucceed(() => Option.none<PersistedToken>()),
      );
      if (Option.isSome(stored)) yield* revokeRiparianRefreshToken(stored.value);
    }
    yield* secrets.remove(binding.value.secretName);
    return "cleared" as const;
  });

  const clear = semaphore.withPermits(1)(
    removeCredential().pipe(
      Effect.mapError((cause) => new CloudCliCredentialRemovalError({ cause })),
      Effect.provide(services),
    ),
  );

  const login = Effect.fn("cloud.cli_token.login")(function* (metadata: CloudCliOAuthConfig) {
    const hostedAppUrl = yield* hostedAppUrlConfig;
    const { verifier, challenge, state } = yield* makePkceRequest;
    const callback = yield* Deferred.make<string>();
    const layerCallbackRoute = HttpRouter.add(
      "GET",
      "/callback",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.originalUrl, metadata.redirectUri);
        const code = url.searchParams.get("code");
        if (url.searchParams.get("state") !== state || !code) {
          return HttpServerResponse.text("Invalid T3 Connect authorization callback.", {
            status: 400,
          });
        }
        yield* Deferred.succeed(callback, code);
        return HttpServerResponse.html(renderLoopbackAuthorizationCompleteHtml());
      }),
    );
    yield* HttpRouter.serve(layerCallbackRoute, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: metadata.loopbackPort,
          disablePreemptiveShutdown: true,
        }),
      ),
      Layer.build,
    );
    // /connect establishes a Clerk session first; /oauth/authorize loses parameters across sign-in.
    const authorizationUrl = buildConnectAuthorizeRequestUrl({
      hostedAppUrl,
      state,
      challenge,
      loopbackPort: metadata.loopbackPort,
    });
    yield* Console.log(formatLoopbackAuthorizationPrompt(authorizationUrl));
    const authorization = yield* waitForLoopbackAuthorization({
      authorizationUrl,
      callback: Deferred.await(callback).pipe(
        Effect.timeout(CLOUD_CLI_OAUTH_CALLBACK_TIMEOUT),
        Effect.catchTags({
          TimeoutError: (cause) => Effect.fail(new CloudCliAuthorizationTimeoutError({ cause })),
        }),
      ),
      terminal,
      launchBrowser: externalLauncher.launchBrowser,
    });
    if (authorization._tag === "HeadlessRequested") {
      return authorization;
    }
    const { token } = yield* exchangeToken(metadata, {
      grant_type: "authorization_code",
      code: authorization.code,
      redirect_uri: metadata.redirectUri,
      client_id: metadata.clientId,
      code_verifier: verifier,
    });
    return { _tag: "Authorized", token } as const;
  });

  // On-Prem sign-in is Riparian's device flow; Enter opens the approval page on this device.
  const riparianLogin = Effect.fn("cloud.cli_token.riparian_login")(function* (
    auth: RiparianCliAuthConfig,
  ) {
    const authorization = yield* startRiparianDeviceAuthorization(auth);
    const url = authorization.verification_uri_complete ?? authorization.verification_uri;
    const expiresIn = Duration.seconds(authorization.expires_in);
    yield* Console.log(formatRiparianDevicePrompt(url, authorization.user_code, expiresIn));
    const poll = yield* pollDeviceToken(
      auth,
      authorization.device_code,
      authorization.interval === undefined
        ? DEVICE_AUTHORIZATION_DEFAULT_INTERVAL
        : Duration.seconds(authorization.interval),
    ).pipe(
      Effect.timeout(expiresIn),
      Effect.catchTags({
        TimeoutError: (cause) => Effect.fail(new CloudCliAuthorizationTimeoutError({ cause })),
      }),
      Effect.forkScoped,
    );
    const input = yield* terminal.readInput.pipe(Effect.option);
    while (true) {
      const result = Option.isNone(input)
        ? ({ _tag: "Done", value: yield* Fiber.join(poll) } as const)
        : yield* Effect.raceFirst(
            Fiber.join(poll).pipe(Effect.map((value) => ({ _tag: "Done", value }) as const)),
            readLoopbackAuthorizationAction(input.value).pipe(
              Effect.map((action) => ({ _tag: "Key", action }) as const),
            ),
          );
      if (result._tag === "Done") return result.value;
      if (result.action !== "open-browser") continue;
      yield* externalLauncher
        .launchBrowser(url)
        .pipe(
          Effect.catch(() =>
            Console.warn("Could not open a browser on this device. Open the URL above manually."),
          ),
        );
    }
  });

  const getExistingNoLock = Effect.fn("cloud.cli_token.get_existing_no_lock")(function* (
    binding: CredentialBinding,
  ) {
    const token = yield* read(binding);
    if (Option.isNone(token)) return token;
    const now = yield* Clock.currentTimeMillis;
    if (isFresh(token.value, now)) {
      return token;
    }
    if (binding.riparian !== undefined) {
      return Option.some(yield* refreshRiparian(binding, token.value).pipe(Effect.uninterruptible));
    }
    const metadata = yield* cloudCliOAuthConfig;
    return Option.some(
      // The endpoint can rotate the refresh token before shutdown interrupts us.
      // Keep the lock through persistence; the exchange still times out internally.
      yield* refresh(metadata, token.value).pipe(
        Effect.flatMap((refreshed) => persist(binding, refreshed)),
        Effect.uninterruptible,
      ),
    );
  });

  const getExisting = semaphore.withPermits(1)(
    resolveOptionalCredentialBinding.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: getExistingNoLock,
        }),
      ),
      Effect.mapError((cause) =>
        isCloudCliCredentialRefreshError(cause)
          ? cause
          : new CloudCliCredentialRefreshError({
              cause,
              ...(HttpClientError.isHttpClientError(cause) &&
              cause.reason._tag === "StatusCodeError"
                ? { status: cause.reason.response.status }
                : {}),
            }),
      ),
      Effect.provide(services),
    ),
  );
  const hasCredential = semaphore.withPermits(1)(
    resolveOptionalCredentialBinding.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(false),
          onSome: (binding) => read(binding).pipe(Effect.map(Option.isSome)),
        }),
      ),
      Effect.mapError((cause) => new CloudCliCredentialReadError({ cause })),
    ),
  );
  const get = semaphore.withPermits(1)(
    Effect.gen(function* () {
      const binding = yield* resolveCredentialBinding;
      const token = yield* getExistingNoLock(binding).pipe(
        Effect.orElseSucceed(() => Option.none<PersistedToken>()),
      );
      if (Option.isSome(token)) {
        return { _tag: "Authorized", token: token.value } as const;
      }
      if (binding.riparian !== undefined) {
        const { token: authorized } = yield* Effect.scoped(riparianLogin(binding.riparian));
        return { _tag: "Authorized", token: yield* persist(binding, authorized) } as const;
      }
      const authorization = yield* Effect.scoped(login(yield* cloudCliOAuthConfig));
      return authorization._tag === "Authorized"
        ? ({ _tag: "Authorized", token: yield* persist(binding, authorization.token) } as const)
        : authorization;
    }).pipe(
      Effect.mapError((cause) =>
        Terminal.isQuitError(cause) || isCloudCliTokenManagerError(cause)
          ? cause
          : new CloudCliAuthorizationError({ cause }),
      ),
      Effect.provide(services),
    ),
  );
  const store = Effect.fn("cloud.cli_token.store")(function* (token: PersistedToken) {
    yield* semaphore.withPermits(1)(
      resolveCredentialBinding.pipe(
        Effect.flatMap((binding) => persist(binding, token)),
        Effect.asVoid,
        Effect.mapError((cause) => new CloudCliAuthorizationError({ cause })),
      ),
    );
  });

  return CloudCliTokenManager.of({ get, getExisting, hasCredential, store, clear });
});

export const layer = Layer.effect(CloudCliTokenManager, make);
