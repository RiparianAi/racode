import { describe, expect, it } from "vite-plus/test";

import {
  isDesktopRuntimeExternalDependency,
  selectDesktopRuntimeExternalDependencies,
} from "./desktop-external-packages.ts";

const dependencies = {
  "@clerk/electron-passkeys": "1.0.0",
  "@napi-rs/keyring": "1.0.0",
  "playwright-core": "1.0.0",
  effect: "4.0.0",
};

describe("desktop runtime externals", () => {
  it("stages Clerk passkeys for Cloud", () => {
    expect(isDesktopRuntimeExternalDependency("@clerk/electron-passkeys")).toBe(true);
    expect(Object.keys(selectDesktopRuntimeExternalDependencies(dependencies)).sort()).toEqual([
      "@clerk/electron-passkeys",
      "@napi-rs/keyring",
      "playwright-core",
    ]);
  });

  it("never stages or externalizes Clerk for On-Prem", () => {
    expect(isDesktopRuntimeExternalDependency("@clerk/electron-passkeys", "onprem")).toBe(false);
    expect(isDesktopRuntimeExternalDependency("@napi-rs/keyring", "onprem")).toBe(true);
    expect(
      Object.keys(selectDesktopRuntimeExternalDependencies(dependencies, "onprem")).sort(),
    ).toEqual(["@napi-rs/keyring", "playwright-core"]);
  });
});
