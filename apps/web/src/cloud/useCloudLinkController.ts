import { useAtomValue } from "@effect/atom-react";
import { useAuth } from "@clerk/react";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthRelayReadScope, AuthRelayWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CloudEnvironmentLinkError,
  type CloudLinkDesiredState,
} from "@t3tools/client-runtime/cloud-link";
import { ManagedRelay, relayFailureReason } from "@t3tools/client-runtime/relay";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { useMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";

import { stackedThreadToast } from "../components/ui/toastHelpers";
import { relayEnvironmentDiscovery } from "../state/relay";
import {
  readEnvironmentCanConfigureRelay,
  readEnvironmentScope,
  useEnvironmentCanConfigureRelay,
} from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { refreshManagedTunnelUsage } from "./managedRelayState";
import {
  linkEnvironment as linkEnvironmentAtom,
  unlinkEnvironment as unlinkEnvironmentAtom,
  updateEnvironmentPreferences as updateEnvironmentPreferencesAtom,
} from "./linkEnvironmentAtoms";
import { readCachedCloudLinkState, useCloudLinkState } from "./cloudLinkState";
import { isOnPremLinkHeldElsewhere, onPremRelayErrorMessage } from "../riparian/onPremConnect";
import { isRiparianOnPremMode } from "../riparian/riparianConfig";
import { resolveCloudPublicConfig, resolveRelayClerkTokenOptions } from "./publicConfig";
import {
  cloudChangeReplacesLink,
  isConnectActive,
  isManagedTunnelActive,
  relinkReplacesExisting,
} from "@t3tools/client-runtime/t3-connect-state";

const isCloudEnvironmentLinkError = Schema.is(CloudEnvironmentLinkError);
const isManagedRelayRequestFailedError = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
const isManagedRelayClientError = Schema.is(ManagedRelay.ManagedRelayClientError);

/** The account's tunnel cap when the relay refused a new tunnel for being at it. */
function tunnelLimitFromLinkFailure(cause: unknown): number | null {
  if (!isCloudEnvironmentLinkError(cause)) return null;
  const relayCause = cause.cause;
  if (!isManagedRelayRequestFailedError(relayCause)) return null;
  return relayCause.relayError?._tag === "RelayEnvironmentLinkLimitExceededError"
    ? relayCause.relayError.maxTunnels
    : null;
}

export function useCloudLinkController(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const onPrem = isRiparianOnPremMode();
  const { getToken, isSignedIn, userId } = useAuth();
  const owner = { userId, relayUrl: resolveCloudPublicConfig().relayUrl };
  const onPremOwner = onPrem ? owner : null;
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const linkEnvironment = useAtomCommand(linkEnvironmentAtom, {
    reportFailure: false,
  });
  const unlinkEnvironment = useAtomCommand(unlinkEnvironmentAtom, {
    reportFailure: false,
  });
  const updateEnvironmentPreferences = useAtomCommand(updateEnvironmentPreferencesAtom, {
    reportFailure: false,
  });
  const cloudLinkState = useCloudLinkState(environmentId);
  const relayEnvironments = useAtomValue(relayEnvironmentDiscovery.stateValueAtom).environments;
  const relayProviderKind = environmentId
    ? relayEnvironments.get(environmentId)?.environment.endpoint.providerKind
    : undefined;
  const [operationError, setOperationError] = useState<string | null>(null);
  const [tunnelLimit, setTunnelLimit] = useState<number | null>(null);

  const reportUpdateFailure = (cause: unknown, reason?: string) => {
    const message = thrownErrorMessage(cause, m) ?? m(msg("Could not update T3 Connect access."));
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not update T3 Connect", { message, traceId, cause });
    setOperationError(traceId ? m(msg`${{ message }} Trace ID: ${{ traceId }}`) : message);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not update T3 Connect")),
        description:
          reason ?? onPremRelayErrorMessage(cause, m) ?? relayFailureReason(cause, m) ?? message,
        ...(traceId
          ? {
              actionProps: {
                children: m(msg("Copy trace ID")),
                onClick: () => void navigator.clipboard?.writeText(traceId),
              },
              actionVariant: "outline",
            }
          : {}),
        data: { hideCopyButton: true },
      }),
    );
  };

  const linkData = cloudLinkState.data;
  const linkRevoked = linkData?.linkRevoked ?? false;
  const connectActive = linkData
    ? isConnectActive(linkData, relayProviderKind, onPremOwner)
    : false;
  const managedTunnelOutOfSync =
    !onPrem && linkData !== null && !connectActive && isManagedTunnelActive(linkData, undefined);
  // Another account's or relay's preference must not carry over when this account registers.
  const publishAgentActivity =
    linkData !== null &&
    linkData.publishAgentActivity &&
    !(onPremOwner && isOnPremLinkHeldElsewhere(linkData, onPremOwner));
  const holdWebhooksWhileOffline = cloudLinkState.data?.holdWebhooksWhileOffline ?? false;
  const linked = !linkRevoked && (cloudLinkState.data?.linked ?? false);
  const canConfigureRelay = useEnvironmentCanConfigureRelay(environmentId);
  const needsRelayConfiguration = (desired: CloudLinkDesiredState) =>
    !canConfigureRelay &&
    linkData !== null &&
    cloudChangeReplacesLink(linkData, relayProviderKind, desired, onPremOwner);

  const reconcileCloudState = async (
    desired: CloudLinkDesiredState,
    /** This client is connected through the tunnel that `desired` removes. */
    throughTunnel = false,
  ): Promise<boolean> => {
    setOperationError(null);
    setTunnelLimit(null);
    const target = cloudLinkState.target;
    if (!target) {
      reportUpdateFailure(new Error(m(msg("Choose an environment first."))));
      return false;
    }
    const environmentId = target.environmentId;
    const canManageLink = () => {
      if (
        !readEnvironmentScope(environmentId, AuthRelayReadScope) ||
        !readEnvironmentScope(environmentId, AuthRelayWriteScope)
      ) {
        reportUpdateFailure(
          new Error(
            m(msg("This connection needs permission to view and manage T3 Connect settings.")),
          ),
        );
        return false;
      }
      return true;
    };
    const readLinkState = () => {
      const state = readCachedCloudLinkState(target);
      if (state === null) {
        reportUpdateFailure(
          new Error(m(msg("Wait until the current T3 Connect settings can be read."))),
        );
      }
      return state;
    };
    if (!canManageLink()) return false;
    if (onPrem && desired.publish && !desired.managedTunnel) {
      reportUpdateFailure(
        new Error(m(msg("Turn on T3 Connect before publishing agent activity."))),
      );
      return false;
    }
    const wantsLink = desired.managedTunnel || desired.publish;
    const initialLinkState = wantsLink ? readLinkState() : null;
    if (wantsLink && initialLinkState === null) return false;
    const cachedLinkState = readCachedCloudLinkState(target);
    // An On-Prem preference change stays between this client and the environment, and so does
    // disconnecting a registration whose relay entry is not this account's to delete.
    const needsToken =
      onPremOwner === null ||
      (initialLinkState === null
        ? cachedLinkState === null || !isOnPremLinkHeldElsewhere(cachedLinkState, onPremOwner)
        : cloudChangeReplacesLink(initialLinkState, relayProviderKind, desired, onPremOwner));
    const tokenResult = await settlePromise(async () =>
      needsToken ? await getToken(resolveRelayClerkTokenOptions()) : null,
    );
    if (!canManageLink()) return false;

    // A failed mutation may have partially applied, so refresh server state on every exit.
    if (!wantsLink) {
      // Unlink needs no relay token; failed token reads must still allow it.
      const unlinkResult = await unlinkEnvironment({
        target,
        clerkToken: tokenResult._tag === "Success" ? (tokenResult.value ?? null) : null,
        ...(throughTunnel ? { throughTunnel: true } : {}),
      });
      refreshManagedTunnelUsage();
      if (unlinkResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(unlinkResult)) {
          const cause = squashAtomCommandFailure(unlinkResult);
          // Only the relay delete fails with a relay error, and it runs after the local unlink.
          const relayKeptLink =
            isCloudEnvironmentLinkError(cause) && isManagedRelayClientError(cause.cause);
          reportUpdateFailure(
            cause,
            relayKeptLink
              ? m(msg("Disconnected here, but T3 Connect still lists it. Remove it in Account."))
              : undefined,
          );
        }
        cloudLinkState.refresh();
        await refreshRelayEnvironments();
        return false;
      }
    } else {
      const currentLinkState = readLinkState();
      if (currentLinkState === null) return false;
      if (tokenResult._tag === "Failure") {
        reportUpdateFailure(squashAtomCommandFailure(tokenResult));
        return false;
      }
      const clerkToken = tokenResult.value;
      const replacesLink = cloudChangeReplacesLink(
        currentLinkState,
        relayProviderKind,
        desired,
        onPremOwner,
      );
      if (!clerkToken && (needsToken || replacesLink)) {
        reportUpdateFailure(new Error(m(msg("Sign in to T3 Connect before enabling this."))));
        return false;
      }
      const replacesExisting = relinkReplacesExisting(currentLinkState, owner, onPrem);
      if (clerkToken && replacesLink) {
        if (!readEnvironmentCanConfigureRelay(environmentId)) {
          reportUpdateFailure(
            new Error(
              m(
                msg(
                  "This connection needs the relay configuration permission to configure T3 Connect.",
                ),
              ),
            ),
          );
          return false;
        }
        const linkResult = await linkEnvironment({
          target,
          clerkToken,
          mode: desired.managedTunnel ? "managed" : "publish_only",
          ...(replacesExisting
            ? { replaceExisting: true, publishAgentActivity: desired.publish }
            : {}),
        });
        // Any link attempt can change the account's tunnel count.
        refreshManagedTunnelUsage();
        if (linkResult._tag === "Failure") {
          if (!isAtomCommandInterrupted(linkResult)) {
            const cause = squashAtomCommandFailure(linkResult);
            // The caller shows an upgrade prompt instead of an error.
            const limit = onPrem ? null : tunnelLimitFromLinkFailure(cause);
            if (limit === null) reportUpdateFailure(cause);
            else setTunnelLimit(limit);
          }
          cloudLinkState.refresh();
          return false;
        }
      }
      // A replacement saves the activity preference together with the new link.
      const preferencesSaved =
        replacesLink && replacesExisting && desired.holdWebhooksWhileOffline === undefined;
      if (!preferencesSaved) {
        if (!canManageLink() || readLinkState() === null) {
          cloudLinkState.refresh();
          return false;
        }
        const prefResult = await updateEnvironmentPreferences({
          target,
          publishAgentActivity: desired.publish,
          ...(desired.holdWebhooksWhileOffline === undefined
            ? {}
            : { holdWebhooksWhileOffline: desired.holdWebhooksWhileOffline }),
        });
        if (prefResult._tag === "Failure") {
          if (!isAtomCommandInterrupted(prefResult)) {
            reportUpdateFailure(squashAtomCommandFailure(prefResult));
          }
          cloudLinkState.refresh();
          return false;
        }
      }
    }

    cloudLinkState.refresh();
    const refreshResult = await refreshRelayEnvironments();
    // On-Prem, the change is saved even when the relay list cannot be read right now.
    if (!onPrem && refreshResult._tag === "Failure" && !isAtomCommandInterrupted(refreshResult)) {
      reportUpdateFailure(squashAtomCommandFailure(refreshResult));
      return false;
    }
    return true;
  };

  return {
    isSignedIn,
    linkState: cloudLinkState,
    linked,
    linkRevoked,
    onPrem,
    connectActive,
    /** On-Prem: another account, or another relay, holds this environment's registration. */
    registeredElsewhere: onPrem && isSignedIn !== undefined && linked && !connectActive,
    managedTunnelOutOfSync,
    publishAgentActivity,
    holdWebhooksWhileOffline,
    operationError,
    tunnelLimit,
    needsRelayConfiguration,
    reconcileCloudState,
  };
}
