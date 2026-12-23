import { ManagedRelay } from "@t3tools/client-runtime/relay";
import type { AdvertisedEndpoint } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-react";

import { resolveRiparianConfig } from "./riparianConfig";

export interface OnPremDirectEndpoint {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

const LOCAL_ONLY_HOSTNAME = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/iu;

/** The address other devices can use, or null while this machine only serves itself. */
export function selectOnPremDirectEndpoint(
  endpoints: ReadonlyArray<AdvertisedEndpoint>,
): OnPremDirectEndpoint | null {
  const reachable = endpoints.filter(
    (endpoint) =>
      // Custom endpoints are only ever `unknown`; registering one could publish a dead address.
      endpoint.status === "available" &&
      endpoint.reachability !== "loopback" &&
      URL.canParse(endpoint.httpBaseUrl) &&
      !LOCAL_ONLY_HOSTNAME.test(new URL(endpoint.httpBaseUrl).hostname),
  );
  const selected = reachable.find((endpoint) => endpoint.isDefault) ?? reachable[0];
  if (!selected) return null;
  const { origin } = new URL(selected.httpBaseUrl);
  return { httpBaseUrl: origin, wsBaseUrl: origin.replace(/^http/u, "ws") };
}

/** Reads the desktop app's own addresses. Never changes network access. */
export const readOnPremDirectEndpoint: Effect.Effect<OnPremDirectEndpoint | null> = Effect.promise(
  async () => {
    const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
    if (!bridge?.getAdvertisedEndpoints) return null;
    return bridge.getAdvertisedEndpoints().then(selectOnPremDirectEndpoint, () => null);
  },
);

const isRequestFailed = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isRequestTimeout = Schema.is(ManagedRelay.ManagedRelayRequestTimeoutError);

/**
 * What to check when the customer's own relay did not answer, or null when it did. Cloud's
 * DNS and firewall advice does not fit a self-hosted relay.
 */
export function onPremRelayFailureMessage(cause: unknown, m: M): string | null {
  for (let current = cause, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const { relayUrl, authBaseUrl } = resolveRiparianConfig();
    const sharesServerUrl = relayUrl === authBaseUrl;
    if (
      isRequestTimeout(current) ||
      (isRequestFailed(current) && current.transportFailed === true)
    ) {
      return sharesServerUrl
        ? m(
            msg`Could not reach the relay at ${{ relayUrl }}. If your relay has its own address, set the Relay URL in your Riparian server settings.`,
          )
        : m(
            msg`Could not reach the relay at ${{ relayUrl }}. Check that it is running and that this device can reach it.`,
          );
    }
    if (isRequestFailed(current)) {
      if (current.relayError || (current.status !== 404 && current.status !== 405)) return null;
      return sharesServerUrl
        ? m(
            msg`No relay answered at ${{ relayUrl }}. If your relay has its own address, set the Relay URL in your Riparian server settings.`,
          )
        : m(
            msg`No relay answered at ${{ relayUrl }}. Check the Relay URL in your Riparian server settings.`,
          );
    }
    current = current.cause;
  }
  return null;
}

/** Registering with the relay does not open this machine to the network, so the copy says both. */
export function onPremRegisteredMessage(m: M): string {
  return m(
    msg(
      "This environment is registered with your relay. Only devices that can reach this machine can open it; Network access is a separate setting.",
    ),
  );
}

export function onPremRegisterMessage(m: M): string {
  return m(msg("Register this environment with your relay so your other devices can find it."));
}

/** Settings copy for the T3 Connect and activity rows, where registration gates publishing. */
export function onPremConnectRowCopy(
  input: { readonly signedOut: boolean; readonly registered: boolean },
  m: M,
): { readonly connect: string; readonly activity: string } {
  return {
    connect: input.signedOut
      ? m(msg("Sign in to register this environment with your relay."))
      : input.registered
        ? onPremRegisteredMessage(m)
        : onPremRegisterMessage(m),
    activity: input.registered
      ? m(msg("Send activity to mobile notifications and Live Activities."))
      : m(msg("Turn on T3 Connect to send activity to mobile notifications and Live Activities.")),
  };
}
