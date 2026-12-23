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
const onpremPreload = clerkFreePreload.replace(
  "getClientPlatform:",
  'riparianEdition: "onprem", getClientPlatform:',
);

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
    verifyPreloadBundle(onpremPreload, { edition: "onprem" });
    for (const name of [
      "__clerk_internal_electron_passkeys",
      "__clerk_internal_electron",
      "__Clerk_bridge",
    ]) {
      assert.throws(
        () =>
          verifyPreloadBundle(
            `${onpremPreload}\nelectron.contextBridge.exposeInMainWorld("${name}", {});`,
            { edition: "onprem" },
          ),
        `On-Prem desktop preload bundle exposes Clerk: ${name}`,
      );
    }
  });

  it.each([
    "Promise.resolve().then(exposeClerk);",
    'electron.ipcRenderer.invoke("a").then(exposeClerk);',
    '(async () => { await electron.ipcRenderer.invoke("a"); exposeClerk(); })();',
    'Promise.resolve().then(() => electron.ipcRenderer.invoke("a")).then(exposeClerk);',
    'Promise.all([electron.ipcRenderer.invoke("a")]).then(exposeClerk);',
    'electron.ipcRenderer.invoke("a").then(electron.contextBridge.exposeInMainWorld.bind(null, "__Clerk_bridge", {}));',
  ])("rejects a Clerk global exposed in a microtask by %s in On-Prem", (deferredExposure) => {
    assert.throws(
      () =>
        verifyPreloadBundle(
          `${onpremPreload}
          const exposeClerk = () => electron.contextBridge.exposeInMainWorld("__Clerk_bridge", {});
          ${deferredExposure}`,
          { edition: "onprem" },
        ),
      /On-Prem desktop preload bundle exposes Clerk: __Clerk_bridge/,
    );
  });

  it.each(["while (true) {}", 'electron.ipcRenderer.invoke("a").then(() => { while (true) {} });'])(
    "stops a preload that never finishes: %s",
    (endlessWork) => {
      assert.throws(
        () => verifyPreloadBundle(`${validPreload}\n${endlessWork}`),
        /Script execution timed out/,
      );
    },
  );

  it("rejects a bridge that reports another edition", () => {
    const cloudBridge = onpremPreload.replace('"onprem"', '"cloud"');
    assert.throws(
      () => verifyPreloadBundle(cloudBridge, { edition: "onprem" }),
      /edition mismatch: expected onprem, but desktopBridge reports cloud/,
    );
    assert.throws(
      () => verifyPreloadBundle(`${onpremPreload}\n${exposePasskeys}`),
      /edition mismatch: expected cloud, but desktopBridge reports onprem/,
    );
  });

  it("requires an On-Prem bridge to report its edition", () => {
    assert.throws(
      () => verifyPreloadBundle(clerkFreePreload, { edition: "onprem" }),
      /edition mismatch: expected onprem, but desktopBridge reports undefined/,
    );
  });

  it("reads the edition from the bundle stamp", () => {
    assert.equal(parseBundleEditionStamp('{"edition":"cloud"}', "cloud"), "cloud");
    assert.equal(parseBundleEditionStamp('{"edition":"onprem"}'), "onprem");
    assert.equal(parseBundleEditionStamp(undefined), "cloud");
  });

  it("normalizes the requested edition like the build does", () => {
    assert.equal(parseBundleEditionStamp('{"edition":"onprem"}', " OnPrem "), "onprem");
    assert.equal(parseBundleEditionStamp('{"edition":"cloud"}', "CLOUD"), "cloud");
    assert.equal(parseBundleEditionStamp('{"edition":"onprem"}', " "), "onprem");
  });

  it.each([
    ["a missing stamp when On-Prem was requested", undefined, "onprem", /no edition stamp/],
    ["a missing stamp when mixed-case On-Prem was requested", undefined, " OnPrem ", /no edition/],
    ["a stamp for another edition", '{"edition":"cloud"}', "onprem", /edition mismatch/],
    ["a malformed stamp", "{", undefined, /not valid JSON/],
    ["an unknown stamped edition", '{"edition":"other"}', undefined, /edition stamp "other"/],
    ["a non-canonical stamped edition", '{"edition":"OnPrem"}', "onprem", /edition stamp "OnPrem"/],
    ["an unknown requested edition", '{"edition":"cloud"}', "other", /requested edition "other"/],
    ["a non-string requested edition", '{"edition":"cloud"}', 42, /Unknown requested edition 42/],
  ])("fails closed on %s", (_case, stamp, requestedEdition, message) => {
    assert.throws(() => parseBundleEditionStamp(stamp, requestedEdition), message);
  });
});
