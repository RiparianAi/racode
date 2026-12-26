import { createCloudLinkCommands } from "@t3tools/client-runtime/cloud-link";
import * as Effect from "effect/Effect";
import { getMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { onPremRelayErrorMessage, readOnPremDirectEndpoint } from "../riparian/onPremConnect";
import { isRiparianOnPremMode } from "../riparian/riparianConfig";
import { resolveCloudPublicConfig } from "./publicConfig";
import { ensureRelayClientAvailable } from "./relayClientInstall";

export const cloudLinkCommands = createCloudLinkCommands(
  connectionAtomRuntime,
  "web",
  Effect.map(
    Effect.promise(() => getMessages()),
    (m) => ({
      relayUrl: resolveCloudPublicConfig().relayUrl,
      m,
      prepareTunnel: ensureRelayClientAvailable,
      onPrem: isRiparianOnPremMode(),
      formatRelayError: onPremRelayErrorMessage,
      readDirectEndpoint: () => readOnPremDirectEndpoint,
    }),
  ),
);

export const {
  link: linkEnvironment,
  unlink: unlinkEnvironment,
  updatePreferences: updateEnvironmentPreferences,
  checkReachability,
  readLinkState,
} = cloudLinkCommands;
