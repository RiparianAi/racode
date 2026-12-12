import { getRiparianEditionIdentity, type RiparianEdition } from "@t3tools/shared/riparianEdition";

declare const __T3CODE_BUILD_RIPARIAN_EDITION__: string | undefined;

/** The edition this desktop build was compiled as. It never changes at runtime. */
export const BUILD_RIPARIAN_EDITION: RiparianEdition =
  typeof __T3CODE_BUILD_RIPARIAN_EDITION__ !== "undefined" &&
  __T3CODE_BUILD_RIPARIAN_EDITION__ === "onprem"
    ? "onprem"
    : "cloud";

/** Identity for an edition, defaulting to the compiled one. */
export const desktopEditionIdentity = (edition: RiparianEdition = BUILD_RIPARIAN_EDITION) =>
  getRiparianEditionIdentity(edition);
