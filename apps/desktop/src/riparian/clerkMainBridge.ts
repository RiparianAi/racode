import { createClerkBridge } from "@clerk/electron";
import { storage } from "@clerk/electron/storage";

/** Cloud's Clerk main-process bridge. On-Prem builds alias this module to `clerkMainBridge.onprem.ts`. */
export function createDesktopClerkBridge(input: {
  readonly tokenDirectory: string;
  readonly scheme: string;
  readonly host: string;
}): { readonly cleanup: () => void } {
  return createClerkBridge({
    storage: storage({ path: input.tokenDirectory }),
    manageSingleInstanceLock: false,
    passkeys: true,
    renderer: { scheme: input.scheme, host: input.host },
  });
}
