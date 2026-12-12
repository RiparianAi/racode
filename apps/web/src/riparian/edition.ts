import type { RiparianEdition } from "@t3tools/shared/riparianEdition";

declare const __T3CODE_BUILD_RIPARIAN_EDITION__: string | undefined;

/** The edition this web bundle was built as; an On-Prem bundle carries no Clerk code. */
export const BUILD_RIPARIAN_EDITION: RiparianEdition =
  typeof __T3CODE_BUILD_RIPARIAN_EDITION__ !== "undefined" &&
  __T3CODE_BUILD_RIPARIAN_EDITION__ === "onprem"
    ? "onprem"
    : "cloud";

/** The desktop app's compiled edition, or `null` outside the desktop app. */
export function desktopRiparianEdition(): RiparianEdition | null {
  if (typeof window === "undefined") return null;
  return window.desktopBridge?.riparianEdition ?? null;
}

/** RA Code On-Prem: an On-Prem build, or the On-Prem desktop app. Fixed for the page's lifetime. */
export function isRiparianOnPremEdition(): boolean {
  return BUILD_RIPARIAN_EDITION === "onprem" || desktopRiparianEdition() === "onprem";
}
