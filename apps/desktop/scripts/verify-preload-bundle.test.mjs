import { assert, describe, it } from "vite-plus/test";

import { parseBundleEditionStamp, verifyPreloadBundle } from "./verify-preload-bundle.mjs";

const validPreload = `
  const electron = require("electron");
  const PICK_FOLDER_CHANNEL = "desktop:pick-folder";
  electron.contextBridge.exposeInMainWorld("__clerk_internal_electron_passkeys", {});
  electron.contextBridge.exposeInMainWorld("desktopBridge", {
    getClientPlatform: () => process.platform,
    getLocalEnvironmentBootstraps: () => [],
    getPathForFile: () => "",
    pickFolder: (options) => electron.ipcRenderer.invoke(PICK_FOLDER_CHANNEL, options),
  });
`;

const exposePasskeys =
  'electron.contextBridge.exposeInMainWorld("__clerk_internal_electron_passkeys", {});';
const clerkFreePreload = validPreload.replace(exposePasskeys, "");

describe("desktop preload bundle verifier", () => {
  it("rejects a required API whose exposed value is not callable", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          validPreload.replace(
            "getClientPlatform: () => process.platform,",
            "getClientPlatform: undefined,",
          ),
        ),
      /missing executable APIs: getClientPlatform/,
    );
  });

  it("rejects dynamic imports with comments before the opening parenthesis", () => {
    assert.throws(
      () =>
        verifyPreloadBundle(`${validPreload}\nimport /* @vite-ignore */("unsupported-module");`),
      /dynamic import\(\)/,
    );
  });

  it("rejects unsupported require calls with comments before the opening parenthesis", () => {
    assert.throws(
      () => verifyPreloadBundle(`${validPreload}\nrequire /* @__PURE__ */ ("node:fs");`),
      /unsupported sandbox imports: node:fs/,
    );
  });

  it("requires the Clerk passkeys bridge in Cloud", () => {
    verifyPreloadBundle(validPreload, { edition: "cloud" });
    assert.throws(
      () => verifyPreloadBundle(clerkFreePreload),
      /missing executable APIs: __clerk_internal_electron_passkeys exposure/,
    );
  });

  it("rejects any exposed Clerk global in On-Prem", () => {
    verifyPreloadBundle(clerkFreePreload, { edition: "onprem" });
    for (const name of [
      "__clerk_internal_electron_passkeys",
      "__clerk_internal_electron",
      "__Clerk_bridge",
    ]) {
      assert.throws(
        () =>
          verifyPreloadBundle(
            `${clerkFreePreload}\nelectron.contextBridge.exposeInMainWorld("${name}", {});`,
            { edition: "onprem" },
          ),
        `On-Prem desktop preload bundle exposes Clerk: ${name}`,
      );
    }
  });

  it("rejects a bridge that reports another edition", () => {
    const cloudBridge = clerkFreePreload.replace(
      "getClientPlatform:",
      'riparianEdition: "cloud", getClientPlatform:',
    );
    assert.throws(
      () => verifyPreloadBundle(cloudBridge, { edition: "onprem" }),
      /edition mismatch: expected onprem, but desktopBridge reports cloud/,
    );
  });

  it("reads the edition from the bundle stamp", () => {
    assert.equal(parseBundleEditionStamp('{"edition":"cloud"}', "cloud"), "cloud");
    assert.equal(parseBundleEditionStamp('{"edition":"onprem"}'), "onprem");
    assert.equal(parseBundleEditionStamp(undefined), "cloud");
  });

  it.each([
    ["a missing stamp when On-Prem was requested", undefined, "onprem", /no edition stamp/],
    ["a stamp for another edition", '{"edition":"cloud"}', "onprem", /edition mismatch/],
    ["a malformed stamp", "{", undefined, /not valid JSON/],
    ["an unknown stamped edition", '{"edition":"other"}', undefined, /edition stamp "other"/],
    ["an unknown requested edition", '{"edition":"cloud"}', "other", /requested edition "other"/],
  ])("fails closed on %s", (_case, stamp, requestedEdition, message) => {
    assert.throws(() => parseBundleEditionStamp(stamp, requestedEdition), message);
  });
});
