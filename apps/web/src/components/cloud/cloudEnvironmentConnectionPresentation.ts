import {
  connectionErrorText,
  connectionStatusText,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { onPremRelayErrorMessage } from "~/riparian/onPremConnect";

export interface SavedCloudEnvironmentConnectionPresentation {
  readonly buttonLabel: string;
  readonly statusText: string;
  /** Why the connection failed, without the phase wording `statusText` adds. */
  readonly detail: string | null;
  readonly tone: "connected" | "connecting" | "error" | "idle";
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function presentSavedCloudEnvironmentConnection(
  connection: EnvironmentConnectionPresentation,
  resolve: MessageResolver = mSource,
): SavedCloudEnvironmentConnectionPresentation {
  const onPremDetail =
    connection.phase === "error" ||
    (connection.phase === "reconnecting" && !connection.awaitingApproval)
      ? onPremRelayErrorMessage(connection.cause, resolve)
      : null;
  const statusText = onPremDetail ?? connectionStatusText(connection, resolve);
  const detail = onPremDetail ?? connectionErrorText(connection, resolve);
  switch (connection.phase) {
    case "connected":
      return {
        buttonLabel: resolve(msg("Connected")),
        statusText,
        detail,
        tone: "connected",
      };
    case "connecting":
      return {
        buttonLabel: resolve(msg("Connecting…")),
        statusText,
        detail,
        tone: "connecting",
      };
    case "reconnecting":
      return {
        buttonLabel: connection.awaitingApproval
          ? resolve(msg("Waiting for approval…"))
          : resolve(msg("Reconnecting…")),
        statusText,
        detail,
        tone: "connecting",
      };
    case "unsupported":
      return {
        buttonLabel: resolve(msg("Client not supported")),
        statusText,
        detail,
        tone: "idle",
      };
    case "error":
      return {
        buttonLabel: resolve(msg("Connection failed")),
        statusText,
        detail,
        tone: "error",
      };
    case "offline":
      return {
        buttonLabel: resolve(msg("Offline")),
        statusText,
        detail,
        tone: "idle",
      };
    case "available":
      return {
        buttonLabel: resolve(msg("Not connected")),
        statusText,
        detail,
        tone: "idle",
      };
  }
}
