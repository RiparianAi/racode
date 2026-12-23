import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

const { renderRoot } = vi.hoisted(() => ({ renderRoot: vi.fn<(root: ReactNode) => void>() }));

vi.mock("./appInit", () => ({
  startAppServices: () => ({
    load: async () => {},
    routesById: {},
    state: { location: { pathname: "/" } },
    getMatchedRoutes: () => ({ matchedRoutes: [] }),
  }),
}));
vi.mock("./AppRoot", () => ({ AppRoot: () => "app" }));
vi.mock("./i18n/runtime", () => ({ whenLocaleReady: async () => {} }));
vi.mock("./i18n/I18nProvider", () => ({
  I18nProvider: ({ children }: { readonly children: ReactNode }) => ["i18n(", children, ")"],
}));
vi.mock("./riparian/RiparianManagedAuthShell", () => ({
  default: ({ children }: { readonly children: ReactNode }) => ["auth(", children, ")"],
}));
vi.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render: renderRoot }) } }));

// Boots the entry in a fresh page that shares the tab's sessionStorage, as a reload does.
async function bootThenFailLazyChunk(sessionStorage: Map<string, string>) {
  vi.resetModules();
  const reload = vi.fn().mockName("location.reload");
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => sessionStorage.get(key) ?? null,
      setItem: (key: string, value: string) => sessionStorage.set(key, value),
      removeItem: (key: string) => sessionStorage.delete(key),
    },
    location: { reload },
  });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { getElementById: () => ({}) });
  try {
    const { boot } = await import("./bootstrap");
    await boot;
    page.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    return reload;
  } finally {
    vi.unstubAllGlobals();
  }
}

it("reloads only once when a lazy chunk fails after every boot", async () => {
  const sessionStorage = new Map<string, string>();

  expect(await bootThenFailLazyChunk(sessionStorage)).toHaveBeenCalledTimes(1);
  expect(await bootThenFailLazyChunk(sessionStorage)).not.toHaveBeenCalled();
});

it("renders the On-Prem auth shell inside the translation provider", async () => {
  vi.resetModules();
  renderRoot.mockClear();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { desktopBridge: { riparianEdition: "onprem" } }),
  );
  vi.stubGlobal("document", { getElementById: () => ({}) });
  try {
    const { startup } = await import("./main");
    await startup;
    const { renderToStaticMarkup } = await import("react-dom/server");
    expect(renderToStaticMarkup(renderRoot.mock.lastCall?.[0])).toBe("i18n(auth(app))");
  } finally {
    vi.unstubAllGlobals();
  }
});
