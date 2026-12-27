import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { parse } from "acorn";

const expectedDesktopBridgeApis = [
  "getClientPlatform",
  "getLocalEnvironmentBootstraps",
  "getPathForFile",
  "pickFolder",
];
const clerkPasskeysGlobal = "__clerk_internal_electron_passkeys";
const clerkGlobalPattern = /^__clerk/i;
const preloadExecutionTimeoutMs = 1_000;
const desktopPackage = JSON.parse(
  NodeFS.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const electronVersion = desktopPackage.dependencies.electron;

const isSyntaxNode = (value) =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const inspectBundle = (source) => {
  const runtimeImports = [];
  const visit = (node) => {
    if (node.type === "ImportExpression") {
      throw new Error("Desktop preload bundle contains a dynamic import() call");
    }

    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      if (node.callee.name === "require") {
        const [argument] = node.arguments;
        if (node.arguments.length !== 1 || argument?.type !== "Literal") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        if (typeof argument.value !== "string") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        runtimeImports.push(argument.value);
      }
    }

    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isSyntaxNode(item)) visit(item);
        }
      } else if (isSyntaxNode(child)) {
        visit(child);
      }
    }
  };

  visit(parse(source, { ecmaVersion: "latest", sourceType: "script" }));
  return runtimeImports;
};

// `microtaskMode` drains only this context's own promises, so Electron's stand-in must be built inside it.
const electronFactorySource = `(recordExposure) => ({
  contextBridge: {
    exposeInMainWorld: (name, api) => recordExposure(name, api),
  },
  ipcRenderer: {
    invoke: () => Promise.resolve(undefined),
    on: () => undefined,
    removeListener: () => undefined,
    sendSync: () => undefined,
  },
  webUtils: {
    getPathForFile: () => "",
  },
})`;

const createSandboxModules = (context, exposedGlobals) => {
  const createElectron = NodeVM.runInContext(electronFactorySource, context);
  const electron = createElectron((name, api) => {
    exposedGlobals.set(name, api);
  });

  return new Map([
    ["electron", electron],
    ["electron/common", electron],
    ["electron/renderer", electron],
    ["events", NodeEvents.default],
    ["node:events", NodeEvents.default],
    ["timers", NodeTimers.default],
    ["node:timers", NodeTimers.default],
    ["url", NodeURL.default],
    ["node:url", NodeURL.default],
  ]);
};

const executeBundle = (source, context, sandboxModules) => {
  const sandboxProcess = {
    contextIsolated: true,
    env: {},
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone CI verifier supplies the preload's host platform without loading Effect.
    platform: process.platform,
    versions: { electron: electronVersion },
  };
  const requireSandboxModule = (moduleName) => {
    if (!sandboxModules.has(moduleName)) {
      throw new Error(
        `Unsupported sandbox module requested during preload execution: ${moduleName}`,
      );
    }
    return sandboxModules.get(moduleName);
  };

  // A real preload loads with the page's DOM; no page events fire while the bundle runs here.
  const document = Object.assign(new EventTarget(), { fullscreenElement: null });
  const window = Object.assign(new EventTarget(), { document });

  Object.assign(context, {
    document,
    process: sandboxProcess,
    require: requireSandboxModule,
    window,
  });
  NodeVM.runInContext(source, context, {
    filename: "desktop-preload.cjs",
    timeout: preloadExecutionTimeoutMs,
  });
};

const isEdition = (value) => value === "cloud" || value === "onprem";

const assertEdition = (value, label) => {
  if (!isEdition(value)) {
    throw new Error(`Unknown ${label} ${JSON.stringify(value)}. Use "cloud" or "onprem".`);
  }
};

const readStampedEdition = (text) => {
  try {
    return JSON.parse(text)?.edition;
  } catch (cause) {
    throw new Error("Desktop bundle edition stamp is not valid JSON", { cause });
  }
};

/** A bundle without a stamp predates editions and is Cloud, so it can never satisfy an On-Prem request. */
export const parseBundleEditionStamp = (text, rawRequestedEdition) => {
  if (rawRequestedEdition != null && typeof rawRequestedEdition !== "string") {
    assertEdition(rawRequestedEdition, "requested edition");
  }
  const requestedEdition = rawRequestedEdition?.trim().toLowerCase() || undefined;
  if (requestedEdition) assertEdition(requestedEdition, "requested edition");

  if (text === undefined) {
    if (requestedEdition === "onprem") {
      throw new Error("Desktop bundle has no edition stamp, but the onprem edition was requested");
    }
    return "cloud";
  }

  const edition = readStampedEdition(text);
  assertEdition(edition, "desktop bundle edition stamp");
  if (requestedEdition && requestedEdition !== edition) {
    throw new Error(
      `Desktop bundle edition mismatch: requested ${requestedEdition}, but the bundle is stamped ${edition}`,
    );
  }
  return edition;
};

export const verifyPreloadBundle = (source, { edition = "cloud" } = {}) => {
  assertEdition(edition, "edition");
  const runtimeImports = inspectBundle(source);
  const exposedGlobals = new Map();
  // Drains promise callbacks before runInContext returns, so deferred exposures are inspected too.
  const context = NodeVM.createContext({}, { microtaskMode: "afterEvaluate" });
  const sandboxModules = createSandboxModules(context, exposedGlobals);
  const unsupportedImports = [...new Set(runtimeImports)]
    .filter((moduleName) => !sandboxModules.has(moduleName))
    .toSorted();

  if (unsupportedImports.length > 0) {
    throw new Error(
      `Desktop preload bundle contains unsupported sandbox imports: ${unsupportedImports.join(", ")}`,
    );
  }

  executeBundle(source, context, sandboxModules);

  const desktopBridge = exposedGlobals.get("desktopBridge");
  const missingApis = expectedDesktopBridgeApis.filter(
    (api) => typeof desktopBridge?.[api] !== "function",
  );
  if (!exposedGlobals.has("desktopBridge")) missingApis.unshift("desktopBridge exposure");
  if (edition === "cloud" && !exposedGlobals.has(clerkPasskeysGlobal)) {
    missingApis.push(`${clerkPasskeysGlobal} exposure`);
  }

  if (missingApis.length > 0) {
    throw new Error(`Desktop preload bundle is missing executable APIs: ${missingApis.join(", ")}`);
  }

  if (edition === "onprem") {
    const clerkGlobals = [...exposedGlobals.keys()].filter((name) => clerkGlobalPattern.test(name));
    if (clerkGlobals.length > 0) {
      throw new Error(`On-Prem desktop preload bundle exposes Clerk: ${clerkGlobals.join(", ")}`);
    }
  }

  const reportedEdition = desktopBridge.riparianEdition;
  // Only the main-process build writes the stamp, so an On-Prem preload must name its own edition.
  if (reportedEdition !== edition && (edition === "onprem" || reportedEdition !== undefined)) {
    throw new Error(
      `Desktop preload bundle edition mismatch: expected ${edition}, but desktopBridge reports ${reportedEdition}`,
    );
  }
};

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const preloadUrl = new URL("../dist-electron/preload.cjs", import.meta.url);
  const source = await NodeFSP.readFile(preloadUrl, "utf8");
  const stampUrl = new URL("../dist-electron/riparian-edition.json", import.meta.url);
  const stamp = await NodeFSP.readFile(stampUrl, "utf8").catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const edition = parseBundleEditionStamp(stamp, process.env.RIPARIAN_EDITION);
  verifyPreloadBundle(source, { edition });
}
