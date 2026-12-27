import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { RiparianEdition } from "@t3tools/shared/riparianEdition";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopAlwaysOn from "../backend/DesktopAlwaysOn.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopNetworkCost from "../app/DesktopNetworkCost.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import {
  RiparianDesktopUpdateBuild,
  type RiparianDesktopUpdateConfig,
} from "../riparian/riparianUpdateConfig.ts";
import type {
  SignedUpdateOffer,
  SignedUpdateProviderOptions,
} from "../riparian/signedUpdateProvider.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

export const flushCallbacks = Effect.yieldNow;

export const ADHOC_CODESIGN_OUTPUT = [
  "Executable=/Applications/RA Code.app/Contents/MacOS/RA Code",
  "Identifier=ai.riparian.racode",
  "CodeDirectory v=20400 size=299 flags=0x2(adhoc) hashes=3+3 location=embedded",
  "Signature=adhoc",
  "TeamIdentifier=not set",
  "",
].join("\n");

export const DEVELOPER_ID_CODESIGN_OUTPUT = [
  "Executable=/Applications/RA Code.app/Contents/MacOS/RA Code",
  "Identifier=ai.riparian.racode",
  "CodeDirectory v=20500 size=446 flags=0x10000(runtime) hashes=3+7 location=embedded",
  "Signature size=8978",
  "Authority=Developer ID Application: Example, Inc. (ABCDE12345)",
  "Authority=Developer ID Certification Authority",
  "Authority=Apple Root CA",
  "TeamIdentifier=ABCDE12345",
  "",
].join("\n");

/** Answers every spawn as `codesign` would, which reports on stderr. */
export const makeCodesignSpawner = (options: {
  readonly output: string;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  readonly onSpawn?: (command: string, args: ReadonlyArray<string>) => void;
}) =>
  ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag === "StandardCommand") {
        options.onSpawn?.(command.command, command.args.map(String));
      }
      const stderr = Stream.make(new TextEncoder().encode(options.output));
      const exitCode = options.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr,
        all: stderr,
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

export interface UpdatesHarnessOptions {
  readonly checkForUpdates?: Effect.Effect<
    void,
    ElectronUpdater.ElectronUpdaterCheckForUpdatesError
  >;
  readonly beforeSetUpdateChannel?: Effect.Effect<void>;
  readonly setUpdateChannelError?: DesktopAppSettings.DesktopSettingsWriteError;
  readonly setDisableDifferentialDownload?: Effect.Effect<void>;
  readonly downloadUpdate?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterDownloadUpdateError>;
  readonly prepareInstall?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterQuitAndInstallError>;
  readonly quitAndInstall?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterQuitAndInstallError>;
  readonly stopBackend?: Effect.Effect<void>;
  readonly startBackend?: Effect.Effect<void>;
  readonly backendDesiredRunning?: boolean;
  readonly backendInstances?: ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly resourcesPath?: string;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly packageType?: string | undefined;
  readonly extractedAppImage?: boolean;
  readonly installRecord?: string | undefined;
  readonly policy?: DesktopUpdatePolicy.UpdatePolicy;
  readonly appVersion?: string;
  /** Starts from in-memory settings with this track saved, as after a restart. */
  readonly savedChannel?: DesktopAppSettings.DesktopSettings["updateChannel"];
  /** Adds a WSL backend beside the primary, as on a Windows host with WSL enabled. */
  readonly wslBackend?: boolean;
  readonly riparianEdition?: RiparianEdition;
  readonly updateBuild?: Partial<RiparianDesktopUpdateConfig>;
  /** The desktop process environment, such as an On-Prem `RIPARIAN_SERVER_URL`. */
  readonly hostEnv?: Record<string, string | undefined>;
  /** What reading a channel's signed manifest returns, or fails with. */
  readonly inspectSignedFeed?: (
    options: SignedUpdateProviderOptions,
  ) => Effect.Effect<SignedUpdateOffer, ElectronUpdater.ElectronUpdaterCheckForUpdatesError>;
  readonly metered?: boolean;
  readonly alwaysOn?: boolean;
}

export function makeHarness(options: UpdatesHarnessOptions = {}) {
  let checkCount = 0;
  let quitAndInstallCount = 0;
  let downloadCount = 0;
  let allowDowngrade = false;
  const checkAllowedDowngrade: boolean[] = [];
  let fullChangelog = false;
  const feedUrls: ElectronUpdater.ElectronUpdaterFeedUrl[] = [];
  const sessionLocks: ReadonlyArray<string>[] = [];
  const updaterSettings: Record<string, unknown> = {};
  let cancelledDownloads = 0;
  let clearedCaches = 0;
  const listeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();
  const sentStates: DesktopUpdateState[] = [];
  const installSteps: string[] = [];

  const addListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName) ?? new Set();
    eventListeners.add(listener);
    listeners.set(eventName, eventListeners);
  };

  const removeListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName);
    if (!eventListeners) {
      return;
    }
    eventListeners.delete(listener);
    if (eventListeners.size === 0) {
      listeners.delete(eventName);
    }
  };

  const layerUpdater = Layer.succeed(ElectronUpdater.ElectronUpdater, {
    setFeedURL: (options) =>
      Effect.sync(() => {
        feedUrls.push(options);
      }),
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: (channel) =>
      Effect.sync(() => {
        updaterSettings.channel = channel;
        // electron-updater turns downgrades on whenever its channel is set.
        allowDowngrade = true;
      }),
    setAllowPrerelease: (value) =>
      Effect.sync(() => {
        updaterSettings.allowPrerelease = value;
      }),
    setDisableWebInstaller: (value) =>
      Effect.sync(() => {
        updaterSettings.disableWebInstaller = value;
      }),
    lockSessionToFeeds: (feeds) =>
      Effect.sync(() => {
        sessionLocks.push(feeds);
      }),
    cancelActiveDownload: Effect.sync(() => {
      cancelledDownloads += 1;
    }),
    clearDownloadCache: Effect.sync(() => {
      clearedCaches += 1;
    }),
    inspectSignedFeed: (feedOptions) =>
      options.inspectSignedFeed?.(feedOptions) ?? Effect.die("unexpected inspectSignedFeed"),
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngrade = value;
      }),
    setFullChangelog: (value) =>
      Effect.sync(() => {
        fullChangelog = value;
      }),
    setDisableDifferentialDownload: (value) =>
      Effect.sync(() => {
        updaterSettings.disableDifferentialDownload = value;
      }).pipe(Effect.andThen(options.setDisableDifferentialDownload ?? Effect.void)),
    checkForUpdates: () =>
      Effect.sync(() => {
        checkCount += 1;
        checkAllowedDowngrade.push(allowDowngrade);
      }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),
    downloadUpdate: Effect.sync(() => {
      downloadCount += 1;
    }).pipe(Effect.andThen(options.downloadUpdate ?? Effect.void)),
    prepareInstall: options.prepareInstall ?? Effect.void,
    quitAndInstall: () =>
      Effect.sync(() => {
        quitAndInstallCount += 1;
        installSteps.push("quitAndInstall");
      }).pipe(Effect.andThen(options.quitAndInstall ?? Effect.void)),
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          addListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
        }),
        () =>
          Effect.sync(() => {
            removeListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
          }),
      ).pipe(Effect.asVoid),
  } satisfies ElectronUpdater.ElectronUpdater["Service"]);

  const layerPowerMonitor = Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
    onSimpleEvent: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => addListener(eventName, listener)),
        () => Effect.sync(() => removeListener(eventName, listener)),
      ),
  });

  const layerWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected BrowserWindow creation"),
    main: Effect.succeedNone,
    currentMainOrFirst: Effect.succeedNone,
    focusedMainOrFirst: Effect.succeedNone,
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: (_channel, state) =>
      Effect.sync(() => {
        sentStates.push(state as DesktopUpdateState);
      }),
    destroyAll: Effect.sync(() => {
      installSteps.push("destroyAll");
    }),
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  const layerSshEnvironment = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
    closeAllTunnels: Effect.sync(() => {
      installSteps.push("closeSshTunnels");
    }),
  });

  let backendDesiredRunning = options.backendDesiredRunning ?? true;
  const stubBackendInstance: DesktopBackendPool.DesktopBackendInstance = {
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    start: Effect.sync(() => {
      backendDesiredRunning = true;
      installSteps.push("startBackend");
    }).pipe(Effect.andThen(options.startBackend ?? Effect.void)),
    stop: () =>
      Effect.sync(() => {
        backendDesiredRunning = false;
      }).pipe(Effect.andThen(options.stopBackend ?? Effect.void)),
    currentConfig: Effect.succeedNone,
    snapshot: Effect.sync(() => ({
      desiredRunning: backendDesiredRunning,
      ready: false,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    })),
    waitForReady: () => Effect.succeed(true),
  };
  const layerBackend = DesktopBackendPool.layerTest(
    options.backendInstances ??
      (options.wslBackend
        ? [
            stubBackendInstance,
            {
              ...stubBackendInstance,
              id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
              label: Effect.succeed("Ubuntu"),
            },
          ]
        : [stubBackendInstance]),
  );

  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: `/tmp/t3-desktop-updates-home-${process.pid}`,
    platform: options.platform ?? "darwin",
    processArch: "x64",
    appVersion: options.appVersion ?? "1.2.3",
    ...(options.riparianEdition === undefined ? {} : { riparianEdition: options.riparianEdition }),
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: options.resourcesPath ?? "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_HOME: `/tmp/t3-desktop-updates-test-${process.pid}`,
          T3CODE_DESKTOP_MOCK_UPDATES: "true",
          T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
          ...options.env,
        }),
      ),
    ),
  );

  let testSettings: DesktopAppSettings.DesktopSettings = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    ...(options.savedChannel === undefined
      ? {}
      : { updateChannel: options.savedChannel, updateChannelConfiguredByUser: true }),
  };
  const setUpdateChannelError = options.setUpdateChannelError;
  const layerSettings =
    setUpdateChannelError || options.beforeSetUpdateChannel || options.savedChannel
      ? Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
          get: Effect.sync(() => testSettings),
          getPreferences: Effect.sync(() => testSettings),
          load: Effect.sync(() => testSettings),
          setMainWindowBounds: () => Effect.die("unexpected main window bounds update"),
          setServerExposureMode: () => Effect.die("unexpected server exposure update"),
          setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
          setUpdateChannel: (channel) =>
            setUpdateChannelError
              ? Effect.fail(setUpdateChannelError)
              : (options.beforeSetUpdateChannel ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      const changed = testSettings.updateChannel !== channel;
                      testSettings = {
                        ...testSettings,
                        updateChannel: channel,
                        updateChannelConfiguredByUser: true,
                      };
                      return { settings: testSettings, changed };
                    }),
                  ),
                ),
          setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
          setWslDistro: () => Effect.die("unexpected WSL distro change"),
          setCustomFrontend: () => Effect.die("unexpected custom frontend change"),
          setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
          setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
          setRiparianServerUrls: () => Effect.die("unexpected Riparian server change"),
          applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
          applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
          useWindowsForLaunch: Effect.die("unexpected WSL Windows fallback"),
        } satisfies DesktopAppSettings.DesktopAppSettings["Service"])
      : DesktopAppSettings.layer;

  const updateRestartMarkers = new Set<string>();
  const updateMarkerContents = new Map<string, string>();
  const installRecords = new Map<string, string>();
  const deletedFiles = new Set<string>();
  let previousInstallRecord = options.installRecord;
  const isInstallRecord = (path: string) =>
    path.endsWith(DesktopUpdates.DESKTOP_UPDATE_INSTALL_RECORD_FILE);
  const layerFileSystem = FileSystem.layerNoop({
    stat: (path) =>
      path === "/missing/AppRun"
        ? Effect.succeed({
            type: "File",
            uid: Option.some(options.extractedAppImage ? 1000 : 0),
          } as FileSystem.File.Info)
        : Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "stat",
              _tag: "NotFound",
              pathOrDescriptor: path,
            }),
          ),
    readFileString: (path) => {
      const marker = updateMarkerContents.get(path);
      if (marker !== undefined) return Effect.succeed(marker);
      const installRecord = isInstallRecord(path)
        ? (installRecords.get(path) ?? previousInstallRecord)
        : undefined;
      if (installRecord !== undefined) return Effect.succeed(installRecord);
      return path === "/missing/resources/package-type" && options.packageType !== undefined
        ? Effect.succeed(options.packageType)
        : Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "readFileString",
              _tag: "NotFound",
              pathOrDescriptor: path,
            }),
          );
    },
    exists: (path) => Effect.succeed(!deletedFiles.has(path)),
    makeDirectory: () => Effect.void,
    writeFileString: (path, data) =>
      Effect.sync(() => {
        if (isInstallRecord(path)) installRecords.set(path, data);
        else {
          if (path.endsWith("/desktop-update-restart")) updateRestartMarkers.add(path);
          updateMarkerContents.set(path, data);
        }
      }),
    rename: (from, to) =>
      Effect.sync(() => {
        const contents = updateMarkerContents.get(from);
        if (contents !== undefined) updateMarkerContents.set(to, contents);
        updateMarkerContents.delete(from);
      }),
    remove: (path) =>
      Effect.sync(() => {
        updateRestartMarkers.delete(path);
        updateMarkerContents.delete(path);
        installRecords.delete(path);
        if (isInstallRecord(path)) previousInstallRecord = undefined;
      }),
  });

  const layer = DesktopUpdates.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.UserId, 1000)),
    Layer.provide(
      options.spawner
        ? Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.spawner)
        : Layer.empty,
    ),
    Layer.provide(layerFileSystem),
    Layer.provide(DesktopUpdatePolicy.layerTest(options.policy)),
    Layer.provide(
      Layer.succeed(DesktopAlwaysOn.DesktopAlwaysOn, {
        isAlwaysOn: Effect.fn("DesktopAlwaysOn.isAlwaysOn")(function* () {
          return yield* Effect.succeed(options.alwaysOn !== false);
        }),
      }),
    ),
    Layer.provide(
      Layer.succeed(DesktopNetworkCost.DesktopNetworkCost, {
        isMetered: Effect.fn("DesktopNetworkCost.isMetered")(function* () {
          return yield* Effect.succeed(options.metered === true);
        }),
      }),
    ),
    Layer.provideMerge(layerUpdater),
    Layer.provideMerge(layerPowerMonitor),
    Layer.provideMerge(layerWindow),
    Layer.provideMerge(layerBackend),
    Layer.provideMerge(layerSshEnvironment),
    Layer.provideMerge(DesktopState.layer),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(
      DesktopConfig.layerTest({
        T3CODE_HOME: `/tmp/t3-desktop-updates-test-${process.pid}`,
        T3CODE_DESKTOP_MOCK_UPDATES: "true",
        T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
        ...options.env,
      }),
    ),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, options.hostEnv ?? {}),
        Layer.succeed(RiparianDesktopUpdateBuild, {
          feedUrl: "https://app.riparianai.dev/releases/t3code",
          updatePublicKeys: [],
          releasePublicKeys: [],
          ...options.updateBuild,
        }),
      ),
    ),
  );

  return {
    layer,
    checkCount: () => checkCount,
    quitAndInstalls: () => quitAndInstallCount,
    installSteps,
    updateRestartMarkers,
    updateInProgressMarker: () =>
      [...updateMarkerContents].find(([path]) => path.endsWith("/desktop-update-in-progress"))?.[1],
    installRecords,
    /** Paths removed behind the app's back, as by a cache cleaner. */
    deletedFiles,
    previousInstallRecord: () => previousInstallRecord,
    downloadCount: () => downloadCount,
    feedUrls: (): ElectronUpdater.ElectronUpdaterFeedUrl[] => feedUrls,
    /** The signed feed folders configured, in order. */
    feedFolders: () => feedUrls.map((feed) => (feed as { url?: string }).url),
    /** The feed folders the updater session allowed after each lock. */
    sessionLocks,
    updaterSettings,
    cancelledDownloads: () => cancelledDownloads,
    clearedCaches: () => clearedCaches,
    fullChangelog: () => fullChangelog,
    /** Whether each feed check could offer an older release, and the flag now. */
    checkAllowedDowngrade,
    allowDowngrade: () => allowDowngrade,
    listenerCount: () =>
      Array.from(listeners.values()).reduce(
        (total, eventListeners) => total + eventListeners.size,
        0,
      ),
    sentStates,
    emit: (eventName: string, payload?: unknown) => {
      for (const listener of listeners.get(eventName) ?? []) {
        listener(payload);
      }
    },
  };
}
