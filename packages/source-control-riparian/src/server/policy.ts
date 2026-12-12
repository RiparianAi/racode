import * as Context from "effect/Context";
import { isRiparianOnPremEdition } from "@t3tools/shared/riparianEdition";

import type { RiparianEndpointPolicy } from "./RiparianConfig.ts";

/** The edition's endpoint policy from an environment, for a host that knows no build edition. */
function policyFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  buildEdition?: string,
): RiparianEndpointPolicy {
  const serverBaseUrl = env.RIPARIAN_SERVER_URL?.trim() || env.RIPARIAN_AUTH_BASE_URL?.trim() || "";
  return {
    onPrem: isRiparianOnPremEdition(env, buildEdition),
    serverBaseUrl: serverBaseUrl === "" ? null : serverBaseUrl,
  };
}

/**
 * Which Riparian servers the driver may reach. The server provides it from its build edition;
 * the default reads only the environment.
 */
export const RiparianPolicy = Context.Reference<RiparianEndpointPolicy>(
  "@t3tools/source-control-riparian/RiparianPolicy",
  { defaultValue: () => policyFromEnvironment(process.env) },
);
