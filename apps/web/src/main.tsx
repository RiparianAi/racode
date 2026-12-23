import "./i18n/initializeI18n";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { trackKeyboardLayout } from "@t3tools/shared/keyboardLayout";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./cloud/publicConfig";
import { BUILD_RIPARIAN_EDITION, isRiparianOnPremEdition } from "./riparian/edition";
import { isRiparianOnPremMode } from "./riparian/riparianConfig";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { I18nProvider } from "./i18n/I18nProvider";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

const router = startAppServices();

const cloudConfig = resolveCloudPublicConfig();
const { clerkPublishableKey } = cloudConfig;

const app = <AppRoot router={router} />;

// An On-Prem build always mounts Riparian sign-in, even before a server is set up; this constant
// branch also lets the bundler drop both Clerk shells from it.
const onPremBuild = BUILD_RIPARIAN_EDITION === "onprem";
const riparianOnPrem = onPremBuild || isRiparianOnPremMode();

// Split by runtime to keep Clerk out of local startup and clerk-js out of browser builds.
const managedAuthShellModule =
  onPremBuild || isRiparianOnPremEdition()
    ? import("./riparian/RiparianManagedAuthShell")
    : hasCloudPublicConfig(cloudConfig)
      ? riparianOnPrem
        ? import("./riparian/RiparianManagedAuthShell")
        : clerkPublishableKey
          ? isElectron
            ? import("./components/clerk/ElectronManagedAuthShell")
            : import("./components/clerk/BrowserManagedAuthShell")
          : null
      : null;

const initialRouteLoad = router.load();
if (isElectron) {
  // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes } = router.getMatchedRoutes(router.state.location.pathname);
  if (matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
  }
}

export const startup = Promise.all([
  managedAuthShellModule?.then((module) => module.default) ?? null,
  // Chained so settings have usually hydrated; English resolves without a chunk load.
  initialRouteLoad.then(whenLocaleReady),
])
  .then(([ManagedAuthShell]) => {
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        {/* Auth shells render translated dialogs outside AppRoot. */}
        <I18nProvider>
          {ManagedAuthShell && (riparianOnPrem || clerkPublishableKey) ? (
            <ManagedAuthShell publishableKey={clerkPublishableKey ?? ""}>{app}</ManagedAuthShell>
          ) : (
            app
          )}
        </I18nProvider>
      </React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
