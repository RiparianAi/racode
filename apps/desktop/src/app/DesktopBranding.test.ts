// oxlint-disable effecttsgo/node-builtin-import -- Reads the committed translation catalogs.
// oxlint-disable t3code/no-mock-soup-in-tests -- pre-existing Riparian fork test stubbing Electron to read the branding seams
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { rebrandTranslationCatalog } from "@t3tools/shared/riparianBrand";
import { describe, expect, it, vi } from "vite-plus/test";

const electron = vi.hoisted(() => ({
  loaded: [] as string[],
  iconEmpty: false,
}));

vi.mock("electron", () => {
  class BrowserWindow {
    #closed: Array<() => void> = [];
    #destroyed = false;
    webContents = { setWindowOpenHandler: () => {}, on: () => {} };
    on() {}
    once(event: string, listener: () => void) {
      if (event === "closed") this.#closed.push(listener);
    }
    isDestroyed() {
      return this.#destroyed;
    }
    loadURL(url: string) {
      electron.loaded.push(url);
      return Promise.resolve();
    }
    destroy() {
      this.#destroyed = true;
      for (const listener of this.#closed) listener();
    }
    close() {
      this.destroy();
    }
  }
  return {
    app: { getPath: () => "/Applications/RA Code.app/Contents/MacOS/RA Code" },
    BrowserWindow,
    ipcMain: { on: () => {}, removeListener: () => {} },
    nativeImage: {
      createFromPath: () => ({
        isEmpty: () => electron.iconEmpty,
        resize: () => ({ toDataURL: () => "data:image/png;base64,AA" }),
      }),
    },
    shell: { showItemInFolder: () => {} },
    systemPreferences: {},
  };
});
vi.mock("../permissions/MacSettingsWindow.ts", () => ({
  settingsHelperBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
  watchMacSettingsWindow: () => () => {},
}));

import { MacPermissionHelper } from "../permissions/MacPermissionHelper.ts";
import { GUIDE, pickerHtml, TERMS, unavailableHtml } from "../window/DesktopFrontendPages.ts";
import { DesktopAppActivationBroker } from "./DesktopAppActivationBroker.ts";

const UPSTREAM_BRAND = /\bT3[ -]Codes?\b|t3\.codes|pingdotgg\/t3code/i;
const PRODUCT_PHRASE = /\bT3 (?:team|tool|home|server|desktop)\b/i;
const LEFTOVER_T3 = /\bT3\b(?![ -]Chat)/;
const CATALOG_DIR = NodePath.join(import.meta.dirname, "../i18n/translations");

const textOf = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(textOf)
      : value !== null && typeof value === "object"
        ? Object.values(value).flatMap(textOf)
        : [];

const readCatalog = (file: string): Record<string, unknown> =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(CATALOG_DIR, file), "utf8"));

describe("RA Code branding in the desktop app", () => {
  it("names RA Code in the macOS permission helper", async () => {
    const helper = new MacPermissionHelper();
    await helper.show("accessibility", "/preload.js", null, ["/icon.png"], () => false);
    const html = decodeURIComponent(electron.loaded.at(-1)!);
    helper.close();
    expect(html).toMatch(/draggable="false"\s*\/?>\s*RA Code\s*<\/button>/);
    expect(html).not.toMatch(UPSTREAM_BRAND);

    electron.iconEmpty = true;
    await expect(
      helper.show("accessibility", "/preload.js", null, ["/icon.png"], () => false),
    ).rejects.toThrow("The packaged RA Code icon is missing.");
    electron.iconEmpty = false;
  });

  it("links custom frontend pages to Riparian", () => {
    expect(GUIDE).toBe(
      "https://github.com/RiparianAi/racode/blob/main/docs/user/custom-frontends.md",
    );
    expect(TERMS).toBe("https://riparian.ai/terms#liability");
    for (const html of [
      pickerHtml("https://frontend.example.com"),
      unavailableHtml({ assetDirectory: "/frontend" } as Parameters<typeof unavailableHtml>[0]),
    ]) {
      expect(html).not.toMatch(UPSTREAM_BRAND);
    }
  });

  it("names RA Code in desktop app activation failures", async () => {
    const broker = new DesktopAppActivationBroker({ requestTimeoutMs: 1_000, activate: () => {} });
    broker.close();
    const response = await broker.request({
      version: 1,
      requestId: "request-1",
      type: "open-workspace",
      workspaceRoot: "/workspace/project",
      platform: "darwin",
    });
    expect(response).toMatchObject({ ok: false, message: "RA Code is shutting down." });
  });

  const english = readCatalog("en.json");
  const productPhraseKeys = Object.keys(english).filter((key) =>
    textOf(english[key]).some((text) => PRODUCT_PHRASE.test(text)),
  );

  it.each(NodeFS.readdirSync(CATALOG_DIR).filter((file) => file.endsWith(".json")))(
    "rebrands every customer-facing T3 name in %s",
    (file) => {
      expect(productPhraseKeys.length).toBeGreaterThan(0);
      const rebranded = rebrandTranslationCatalog(readCatalog(file));
      expect(textOf(rebranded).filter((text) => UPSTREAM_BRAND.test(text))).toEqual([]);
      expect(
        productPhraseKeys.flatMap((key) =>
          textOf(rebranded[key]).filter((text) => LEFTOVER_T3.test(text)),
        ),
      ).toEqual([]);
    },
  );
});
