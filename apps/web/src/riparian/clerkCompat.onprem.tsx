import type { ReactNode } from "react";

import {
  RiparianAuthProvider,
  RiparianUserButton,
  useRiparianClerk,
  useRiparianClerkAuth,
} from "./riparianAuthCore";

// RA Code On-Prem builds alias @clerk/react here, so no Clerk code reaches the bundle. It offers
// the parts of @clerk/react the app uses, backed only by Riparian sign-in.

export { RiparianAuthProvider };

export function ClerkProvider({ children }: { readonly children?: ReactNode }) {
  return <RiparianAuthProvider>{children}</RiparianAuthProvider>;
}

export const useAuth = useRiparianClerkAuth;
export const useClerk = useRiparianClerk;
export const UserButton = RiparianUserButton;
