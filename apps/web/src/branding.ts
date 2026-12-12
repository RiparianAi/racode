import type { DesktopAppBranding } from "@t3tools/contracts";
import { RIPARIAN_MOBILE_APP_URL } from "@t3tools/shared/riparianBrand";
import {
  formatAppDisplayName,
  resolveHostedAppChannelLabel,
  resolveWebAppStageLabel,
} from "./branding.logic";
import { getRiparianEditionIdentity } from "@t3tools/shared/riparianEdition";
import { BUILD_RIPARIAN_EDITION } from "./riparian/edition";
import { resolveRiparianDesktopDownloadUrl } from "./riparian/riparianConfig";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding() ?? null;
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL = resolveHostedAppChannelLabel(HOSTED_APP_CHANNEL);
export const APP_BASE_NAME =
  injectedDesktopAppBranding?.baseName ??
  getRiparianEditionIdentity(BUILD_RIPARIAN_EDITION).baseName;
export const APP_STAGE_LABEL =
  injectedDesktopAppBranding?.stageLabel ??
  resolveWebAppStageLabel({
    hostedAppChannel: HOSTED_APP_CHANNEL,
    development: import.meta.env.DEV,
  });
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL });
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
export const DESKTOP_DOWNLOAD_URL = resolveRiparianDesktopDownloadUrl();
export const MOBILE_APP_URL = RIPARIAN_MOBILE_APP_URL;
