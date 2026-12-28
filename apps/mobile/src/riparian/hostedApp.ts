import Constants from "expo-constants";
import { normalizeRiparianServerUrl } from "@t3tools/shared/riparianEdition";

// Metro has no Vite defines. Initialize the shared link parser before the app imports it.
const origin = Constants.expoConfig?.extra?.hostedAppUrl;
Object.assign(globalThis, {
  __T3CODE_BUILD_HOSTED_APP_URL__:
    (typeof origin === "string" && normalizeRiparianServerUrl(origin)) || "t3code://app",
});
