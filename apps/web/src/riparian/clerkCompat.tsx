import {
  ClerkProvider as UpstreamClerkProvider,
  UserButton as UpstreamUserButton,
  useAuth as upstreamUseAuth,
  useClerk as upstreamUseClerk,
  type ClerkProviderProps,
} from "@clerk/react-upstream";
import type { ComponentProps } from "react";

import {
  RiparianAuthProvider,
  RiparianUserButton,
  useRiparianClerk,
  useRiparianClerkAuth,
} from "./riparianAuthCore";
import { isRiparianOnPremMode } from "./riparianConfig";

// Cloud builds alias @clerk/react here: Clerk, or Riparian sign-in when the t3code-web container's
// runtime config asks for it. On-Prem builds alias @clerk/react to clerkCompat.onprem.tsx instead.

export * from "@clerk/react-upstream";
export { RiparianAuthProvider };

// The sign-in mode is fixed when the page loads, so each hook is chosen once.
const riparianMode = isRiparianOnPremMode();

export function ClerkProvider(props: ClerkProviderProps) {
  if (riparianMode) {
    return <RiparianAuthProvider>{props.children}</RiparianAuthProvider>;
  }
  return <UpstreamClerkProvider {...props} />;
}

const useAuthForMode = (
  riparianMode ? useRiparianClerkAuth : upstreamUseAuth
) as typeof upstreamUseAuth;

export function useAuth(
  params?: Parameters<typeof upstreamUseAuth>[0],
): ReturnType<typeof upstreamUseAuth> {
  return useAuthForMode(params);
}

const useClerkForMode = (
  riparianMode ? useRiparianClerk : upstreamUseClerk
) as typeof upstreamUseClerk;

export function useClerk(): ReturnType<typeof upstreamUseClerk> {
  return useClerkForMode();
}

type UpstreamUserButtonType = typeof UpstreamUserButton;

function UserButtonComponent(props: ComponentProps<UpstreamUserButtonType>) {
  if (riparianMode) {
    return <RiparianUserButton>{props.children}</RiparianUserButton>;
  }
  return <UpstreamUserButton {...props} />;
}

export const UserButton: UpstreamUserButtonType = Object.assign(
  UserButtonComponent,
  UpstreamUserButton,
) as UpstreamUserButtonType;
