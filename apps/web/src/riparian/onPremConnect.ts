import { ManagedRelay } from "@t3tools/client-runtime/relay";
import type { AdvertisedEndpoint, EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-react";

import { resolveRiparianConfig } from "./riparianConfig";

/** The signed-in account and configured relay an On-Prem registration is checked against. */
export interface OnPremOwner {
  readonly userId: string | null | undefined;
  readonly relayUrl: string | null;
}

/** Whether another account or relay holds this registration, so it publishes there. */
export function isOnPremLinkHeldElsewhere(
  linkState: EnvironmentCloudLinkStateResult,
  owner: OnPremOwner,
): boolean {
  return (
    linkState.linked &&
    (linkState.cloudUserId !== owner.userId ||
      owner.relayUrl === null ||
      normalizeSecureRelayUrl(linkState.relayUrl ?? "") !== normalizeSecureRelayUrl(owner.relayUrl))
  );
}

/** Whether the signed-in account holds a live registration with the configured relay. */
export function isOnPremLinkActive(
  linkState: EnvironmentCloudLinkStateResult,
  owner: OnPremOwner,
): boolean {
  return (
    linkState.linked &&
    linkState.linkRevoked !== true &&
    !isOnPremLinkHeldElsewhere(linkState, owner)
  );
}

export interface OnPremDirectEndpoint {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

const LOCAL_ONLY_HOSTNAME = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/iu;

/** The address other devices can use, or null while this machine only serves itself. */
function selectOnPremDirectEndpoint(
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

/** How the relay failed to answer, or null when it answered or the failure is not the relay's. */
function findRelayFailure(cause: unknown): "unreachable" | "missing" | null {
  for (let current = cause, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (isRequestTimeout(current)) return "unreachable";
    if (isRequestFailed(current)) {
      if (current.transportFailed === true) return "unreachable";
      return !current.relayError && (current.status === 404 || current.status === 405)
        ? "missing"
        : null;
    }
    current = current.cause;
  }
  return null;
}

/**
 * What to check when the customer's own relay did not answer, or null when it did or this is
 * not On-Prem. Cloud's DNS and firewall advice does not fit a self-hosted relay.
 *
 * Safe to call in render: the desktop app reads its config over synchronous IPC, so this reads
 * it once, and only for a relay failure.
 */
export function onPremRelayErrorMessage(cause: unknown, m: M): string | null {
  const failure = findRelayFailure(cause);
  if (failure === null) return null;
  const { authMode, relayUrl, authBaseUrl } = resolveRiparianConfig();
  if (authMode !== "riparian") return null;
  const sharesServerUrl = relayUrl === authBaseUrl;
  if (failure === "unreachable") {
    return sharesServerUrl
      ? m(
          msg`Could not reach the relay at ${{ relayUrl }}. If your relay has its own address, set the Relay URL in your Riparian server settings.`,
        )
      : m(
          msg`Could not reach the relay at ${{ relayUrl }}. Check that it is running and that this device can reach it.`,
        );
  }
  return sharesServerUrl
    ? m(
        msg`No relay answered at ${{ relayUrl }}. If your relay has its own address, set the Relay URL in your Riparian server settings.`,
      )
    : m(
        msg`No relay answered at ${{ relayUrl }}. Check the Relay URL in your Riparian server settings.`,
      );
}

/** Registering with the relay does not open this machine to the network, so the copy says both. */
export function onPremRegisteredMessage(m: M): string {
  return m(
    msg(
      "This environment is registered with your relay. Only devices that can reach this machine can open it; Network access is a separate setting.",
    ),
  );
}

/** `registeredElsewhere`: another account or relay holds the registration this would replace. */
export function onPremRegisterMessage(m: M, registeredElsewhere: boolean): string {
  return registeredElsewhere
    ? m(
        msg(
          "This environment is registered with another account or relay. Turn this on to replace that registration with yours.",
        ),
      )
    : m(msg("Register this environment with your relay so your other devices can find it."));
}

/** Says who holds a live registration this app's account and relay do not. */
export function onPremHeldElsewhereMessage(m: M, signedOut: boolean): string {
  return signedOut
    ? m(
        msg(
          "This environment is still registered with an account and relay, and may send activity there. Sign in to manage it, or disconnect it here.",
        ),
      )
    : m(
        msg(
          "This environment is registered with another account or relay, and may still send activity there.",
        ),
      );
}

/** Settings copy for the T3 Connect and activity rows, where registration gates publishing. */
export function onPremConnectRowCopy(
  input: {
    readonly signedOut: boolean;
    readonly registered: boolean;
    readonly registeredElsewhere: boolean;
  },
  m: M,
): { readonly connect: string; readonly activity: string } {
  return {
    connect: input.signedOut
      ? m(msg("Sign in to register this environment with your relay."))
      : input.registered
        ? m(
            msg(
              "This environment is registered with your relay. Only devices that can reach this machine can open it. If you turn on Network access later, turn T3 Connect off and on again to update the registered address.",
            ),
          )
        : onPremRegisterMessage(m, input.registeredElsewhere),
    activity: input.registered
      ? m(msg("Send activity to mobile notifications and Live Activities."))
      : m(msg("Turn on T3 Connect to send activity to mobile notifications and Live Activities.")),
  };
}
