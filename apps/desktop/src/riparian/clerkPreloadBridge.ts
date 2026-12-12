import { exposeClerkBridge } from "@clerk/electron/preload";

/** Cloud's Clerk renderer bridge. On-Prem builds alias this module to `clerkPreloadBridge.onprem.ts`. */
export function exposeDesktopClerkBridge(): void {
  exposeClerkBridge({ passkeys: true });
}
