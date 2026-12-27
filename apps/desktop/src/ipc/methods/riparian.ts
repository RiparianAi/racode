import {
  RiparianAuthRequestSchema,
  RiparianAuthResponseSchema,
  RiparianServerConfigSchema,
  type RiparianAuthPath,
  type RiparianAuthRequest,
  type RiparianAuthResponse,
  type RiparianServerConfig,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeRiparianServerUrl } from "@t3tools/shared/riparianEdition";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import { resolveRiparianServerConfig } from "../../riparian/DesktopRiparianConfig.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export class DesktopRiparianRequestError extends Schema.TaggedError<DesktopRiparianRequestError>()(
  "DesktopRiparianRequestError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const isDesktopRiparianRequestError = Schema.is(DesktopRiparianRequestError);

const AUTH_METHODS: Record<RiparianAuthPath, RiparianAuthRequest["method"]> = {
  "/api/v1/auth/status": "GET",
  "/api/v1/auth/relay-token": "GET",
  "/api/v1/auth/login": "POST",
  "/api/v1/auth/setup": "POST",
  "/api/v1/auth/logout": "POST",
};
const AUTH_REQUEST_TIMEOUT_MS = 15_000;
const MAX_AUTH_RESPONSE_BYTES = 1_048_576;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Sends one Riparian auth request to the configured server, or during setup a status probe to a
 * server the user has typed but not saved. Refuses a request meant for a server that is no longer
 * configured, and never follows redirects, so a session token only reaches the origin it was
 * issued for.
 */
export async function sendRiparianAuthRequest(
  request: RiparianAuthRequest,
  input: { readonly serverUrl: string | null; readonly fetch: Fetch },
): Promise<RiparianAuthResponse> {
  if (AUTH_METHODS[request.path] !== request.method) {
    throw new DesktopRiparianRequestError({
      reason: `${request.path} needs ${AUTH_METHODS[request.path]}.`,
    });
  }
  let origin = input.serverUrl;
  if (request.candidateServerUrl !== undefined) {
    if (request.path !== "/api/v1/auth/status" || request.sessionToken !== undefined) {
      throw new DesktopRiparianRequestError({
        reason: "Only a status check can go to a server that is not saved.",
      });
    }
    origin = normalizeRiparianServerUrl(request.candidateServerUrl);
    if (origin === null) {
      throw new DesktopRiparianRequestError({ reason: "Enter a valid Riparian server URL." });
    }
  } else if (origin !== null) {
    // The server can change while a request is in flight; a token for one must never reach another.
    const expected =
      request.serverUrl === undefined ? null : normalizeRiparianServerUrl(request.serverUrl);
    if (expected !== origin) {
      throw new DesktopRiparianRequestError({
        reason: "The Riparian server changed. Restart RA Code On-Prem to continue.",
      });
    }
  }
  if (origin === null) {
    throw new DesktopRiparianRequestError({ reason: "No Riparian server is set up." });
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (request.body !== undefined) headers["Content-Type"] = "application/json";
  if (request.sessionToken !== undefined) headers.Authorization = `Bearer ${request.sessionToken}`;
  const response = await input.fetch(`${origin}${request.path}`, {
    method: request.method,
    headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS),
  });
  const body = await response.text();
  if (body.length > MAX_AUTH_RESPONSE_BYTES) {
    throw new DesktopRiparianRequestError({ reason: "The Riparian server's reply was too large." });
  }
  return { status: response.status, body };
}

const requireOnPrem = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.riparianEdition !== "onprem") {
    return yield* new DesktopRiparianRequestError({
      reason: "Only RA Code On-Prem connects to a Riparian server.",
    });
  }
});

const currentServerConfig = Effect.gen(function* () {
  const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
  return resolveRiparianServerConfig(settings, yield* HostProcess.Environment);
});

export const getRiparianServerConfig = makeSyncIpcMethod({
  channel: IpcChannels.GET_RIPARIAN_SERVER_CONFIG_CHANNEL,
  result: Schema.NullOr(RiparianServerConfigSchema),
  handler: Effect.fn("desktop.ipc.riparian.getServerConfig")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.riparianEdition !== "onprem") return null;
    return yield* currentServerConfig;
  }),
});

const normalizeOrFail = Effect.fn("desktop.ipc.riparian.normalizeUrl")(function* (
  value: string | null,
  label: string,
) {
  if (value === null || value.trim() === "") return null;
  const normalized = normalizeRiparianServerUrl(value);
  if (normalized === null) {
    return yield* new DesktopRiparianRequestError({
      reason: `Enter a valid ${label} URL: HTTPS, or HTTP on a private network.`,
    });
  }
  return normalized;
});

export const setRiparianServerConfig = makeIpcMethod({
  channel: IpcChannels.SET_RIPARIAN_SERVER_CONFIG_CHANNEL,
  payload: RiparianServerConfigSchema,
  result: RiparianServerConfigSchema,
  handler: Effect.fn("desktop.ipc.riparian.setServerConfig")(function* (
    config: RiparianServerConfig,
  ) {
    yield* requireOnPrem;
    const serverUrl = yield* normalizeOrFail(config.serverUrl, "Riparian server");
    const relayUrl = serverUrl === null ? null : yield* normalizeOrFail(config.relayUrl, "relay");
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const change = yield* settings.setRiparianServerUrls({
      serverUrl,
      // A relay on the server's own origin is the default, so it is not saved separately.
      relayUrl: relayUrl === serverUrl ? null : relayUrl,
    });
    if (change.changed) {
      // The old server's update, in flight or downloaded, must never install from the new one.
      yield* (yield* DesktopUpdates.DesktopUpdates).invalidateFeed;
      // Backends and the relay connection read the server once at launch.
      yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("riparian-server-config-changed");
    }
    return yield* currentServerConfig;
  }),
});

export const riparianAuthRequest = makeIpcMethod({
  channel: IpcChannels.RIPARIAN_AUTH_REQUEST_CHANNEL,
  payload: RiparianAuthRequestSchema,
  result: RiparianAuthResponseSchema,
  handler: Effect.fn("desktop.ipc.riparian.authRequest")(function* (request: RiparianAuthRequest) {
    yield* requireOnPrem;
    const { serverUrl } = yield* currentServerConfig;
    return yield* Effect.tryPromise({
      try: () => sendRiparianAuthRequest(request, { serverUrl, fetch: Electron.net.fetch }),
      catch: (cause) =>
        isDesktopRiparianRequestError(cause)
          ? cause
          : new DesktopRiparianRequestError({
              reason: "Could not reach the Riparian server.",
            }),
    });
  }),
});
