import type { RiparianEndpointPolicy } from "@t3tools/source-control-riparian/server/config";

import { isOnPremServer, resolveRiparianServerBaseUrl } from "./endpoints.ts";

/**
 * Which Riparian servers this server may reach, from its build and its environment. Kept apart
 * from Effect code so the Git credential helper subcommand loads only this and Node built-ins.
 */
export function riparianEndpointPolicy(
  env: Readonly<Record<string, string | undefined>>,
): RiparianEndpointPolicy {
  return {
    onPrem: isOnPremServer(env),
    serverBaseUrl: resolveRiparianServerBaseUrl(env)?.origin ?? null,
  };
}
