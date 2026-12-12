import * as Context from "effect/Context";

import {
  parseReleasePublicKeyList,
  parseUpdatePublicKeyList,
  type ReleasePublicKey,
  type UpdatePublicKey,
} from "@t3tools/shared/riparianUpdateSignature";

declare const __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__: string | undefined;
declare const __T3CODE_BUILD_RIPARIAN_UPDATE_ALLOW_NIGHTLY__: boolean | undefined;
declare const __T3CODE_BUILD_RIPARIAN_UPDATE_PUBLIC_KEYS__: ReadonlyArray<string> | undefined;
declare const __T3CODE_BUILD_RIPARIAN_RELEASE_PUBLIC_KEYS__: ReadonlyArray<string> | undefined;

export interface RiparianDesktopUpdateConfig {
  /** The Cloud feed root, before its channel folder. Empty on On-Prem. */
  readonly feedUrl: string;
  readonly allowNightly: boolean;
  readonly updatePublicKeys: ReadonlyArray<UpdatePublicKey>;
  /** SPKI PEM keys the SSH runtime bootstrap checks `SHA256SUMS.sig` with. */
  readonly releasePublicKeys: ReadonlyArray<ReleasePublicKey>;
}

const parseOrEmpty = <A>(parse: () => ReadonlyArray<A>): ReadonlyArray<A> => {
  try {
    return parse();
  } catch {
    return [];
  }
};

/** What this build trusts and where it updates from, as baked by its Vite config. Unbuilt (test)
 * runs get no keys, so every update check fails closed. */
export const RIPARIAN_DESKTOP_UPDATE_CONFIG: RiparianDesktopUpdateConfig = {
  feedUrl:
    typeof __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__ === "undefined"
      ? ""
      : __T3CODE_BUILD_RIPARIAN_UPDATE_FEED_URL__,
  allowNightly:
    typeof __T3CODE_BUILD_RIPARIAN_UPDATE_ALLOW_NIGHTLY__ === "undefined"
      ? true
      : __T3CODE_BUILD_RIPARIAN_UPDATE_ALLOW_NIGHTLY__,
  updatePublicKeys: parseOrEmpty(() =>
    typeof __T3CODE_BUILD_RIPARIAN_UPDATE_PUBLIC_KEYS__ === "undefined"
      ? []
      : parseUpdatePublicKeyList(__T3CODE_BUILD_RIPARIAN_UPDATE_PUBLIC_KEYS__),
  ),
  releasePublicKeys: parseOrEmpty(() =>
    typeof __T3CODE_BUILD_RIPARIAN_RELEASE_PUBLIC_KEYS__ === "undefined"
      ? []
      : parseReleasePublicKeyList(__T3CODE_BUILD_RIPARIAN_RELEASE_PUBLIC_KEYS__),
  ),
};

/** The baked update config, as a reference tests can replace. */
export const RiparianDesktopUpdateBuild = Context.Reference<RiparianDesktopUpdateConfig>(
  "@t3tools/desktop/riparian/RiparianDesktopUpdateBuild",
  { defaultValue: () => RIPARIAN_DESKTOP_UPDATE_CONFIG },
);
