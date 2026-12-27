import type { DesktopBridge, RiparianServerConfig } from "@t3tools/contracts/ipc";
import { vi } from "vite-plus/test";

/** A desktop bridge for the On-Prem app with a stubbed Riparian server config and auth IPC. */
export function installOnPremDesktopBridge(config: RiparianServerConfig | null) {
  const bridge = {
    riparianEdition: "onprem" as const,
    getRiparianServerConfig: vi.fn(() => config),
    setRiparianServerConfig: vi.fn(async (next: RiparianServerConfig) => next),
    riparianAuthRequest: vi.fn(async () => ({ status: 401, body: "{}" })),
    getAppBranding: () => null,
  };
  const previous = window.desktopBridge;
  window.desktopBridge = bridge as unknown as DesktopBridge;
  return Object.assign(bridge, {
    [Symbol.dispose]: () => {
      if (previous === undefined) delete window.desktopBridge;
      else window.desktopBridge = previous;
      window.localStorage.clear();
    },
  });
}
