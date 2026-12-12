import type { ReactNode } from "react";

// RA Code On-Prem builds alias @clerk/electron/react and @clerk/electron/passkeys here: the
// desktop app has no Clerk bridge, so nothing may load Clerk's Electron client.

export function ClerkProvider({ children }: { readonly children?: ReactNode }): ReactNode {
  return children;
}

export const passkeys = {
  isSupported: (): boolean => false,
};
