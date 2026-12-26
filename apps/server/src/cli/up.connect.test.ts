// oxlint-disable t3code/no-mock-soup-in-tests -- pre-existing Riparian fork On-Prem connect tests using vi.mock
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";
import { connectCommand, onPremSettingsChanged, UpConnectHooks, upCommand } from "./up.ts";

// T3 Connect's flows run only in builds with its public config, and they call
// the relay; this file swaps in the link and unlink steps.
const events = vi.hoisted((): Array<string> => []);
// The CLI link marker, kept in memory instead of the secret store.
const link = vi.hoisted(() => ({
  desired: false,
  mode: "managed" as "managed" | "publish_only",
  replaceRevoked: false,
}));
vi.mock("../cloud/CliState.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cloud/CliState.ts")>()),
  readCliDesiredCloudLink: Effect.sync(() => link.desired),
  readCliDesiredLinkMode: Effect.sync(() => link.mode),
  readCliReplaceRevokedLink: Effect.sync(() => link.replaceRevoked),
  setCliReplaceRevokedLink: (replace: boolean) =>
    Effect.sync(() => {
      link.replaceRevoked = replace;
    }),
  setCliDesiredCloudLink: (desired: boolean, mode: "managed" | "publish_only" = "managed") =>
    Effect.sync(() => {
      link.desired = desired;
      link.mode = mode;
      if (!desired) link.replaceRevoked = false;
    }),
}));
vi.mock("../cloud/publicConfig.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cloud/publicConfig.ts")>()),
  hasCloudPublicConfig: true,
}));
vi.mock("./connect.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./connect.ts")>();
  return {
    ...actual,
    linkEnvironmentForConnect: () =>
      Effect.sync(() => {
        events.push("link");
        link.desired = true;
        link.mode = "managed";
        return { identity: "me@example.com" } as const;
      }),
    disconnectCloud: () =>
      Effect.sync(() => {
        events.push("unlink");
        link.desired = false;
        return { status: "succeeded" } as const;
      }),
    waitForOnPremPairing: () => Effect.sync(() => void events.push("pair")),
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 up with T3 Connect",
  (it) => {
    it.effect("a failed restart after --connect undoes it, then restarts", () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-connect-test-" });
        yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
        const status = {
          supported: true,
          installed: true,
          current: true,
          unitPath: "/home/me/.config/systemd/user/t3code.service",
          logPath: "/home/me/.t3/userdata/logs/boot-service.log",
        };
        const bootService = BootService.BootService.of({
          status: Effect.succeed(status),
          withStopped: (operation) => operation,
          restart: Effect.sync(() => events.push("restart")).pipe(
            Effect.andThen(
              Effect.fail(new BootService.BootServiceCommandError({ step: "restart" })),
            ),
          ),
          install: () => Effect.die("an installed, current service is not reinstalled"),
          uninstall: Effect.succeed(false),
        });

        const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--connect",
        ]).pipe(
          Effect.provideService(BootService.BootService, bootService),
          Effect.provideService(UpConnectHooks, {
            hasCloudPublicConfig: true,
            linkEnvironmentForConnect: () =>
              CliState.setCliDesiredCloudLink(true, "managed").pipe(
                Effect.tap(() => Effect.sync(() => events.push("link"))),
                Effect.as({ identity: "me@example.com" } as const),
              ),
            disconnectCloud: () =>
              CliState.setCliDesiredCloudLink(false).pipe(
                Effect.tap(() => Effect.sync(() => events.push("unlink"))),
                Effect.as({ status: "succeeded" } as const),
              ),
          }),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
              FetchHttpClient.layer,
            ),
          ),
          Effect.exit,
        );

        expect(exit._tag).toBe("Failure");
        // Any unlink comes before the restart on the old settings.
        expect(events).toEqual(["link", "restart", "unlink", "restart"]);
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
        const persistedLink = yield* Effect.all({
          desired: CliState.readCliDesiredCloudLink,
          mode: CliState.readCliDesiredLinkMode,
        }).pipe(
          Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
        );
        expect(persistedLink).toEqual({ desired: false, mode: "managed" });
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe("T3CODE_LAN=false\n");
      }),
    );

    it.effect(
      "t3 connect records replacement intent when starting a stopped service with an existing link",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = true;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-stopped-test-" });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.sync(() => {
                  events.push("restart");
                  return "restarted" as const;
                }),
                install: () => Effect.die("an installed, current service is not reinstalled"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          yield* Command.runWith(connectCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
          );

          expect(events).toEqual(["restart"]);
          expect(link.replaceRevoked).toBe(true);
        }),
    );

    it.effect(
      "t3 connect rolls back replacement intent when service setup fails on a stopped CLI-linked service",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = true;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-rollback-replace-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: false,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when install fails"),
                install: () =>
                  Effect.fail(
                    new BootService.BootServicePrerequisiteError({
                      problem: "user-manager-unavailable",
                    }),
                  ),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          yield* Command.runWith(connectCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
          );

          expect(events).toEqual([]);
          expect(link.replaceRevoked).toBe(false);
        }),
    );

    it.effect(
      "t3 connect refuses a stopped app-linked service when managed policy disables Connect before OAuth",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = false;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-policy-stopped-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
            "{}",
          );
          const policyPath = `${baseDir}/policy.json`;
          yield* fs.writeFileString(
            policyPath,
            JSON.stringify({
              schemaVersion: 1,
              organization: "Acme Corp",
              limits: { connect: false },
            }),
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when policy disables connect"),
                install: () => Effect.die("install should not run"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          const exit = yield* Command.runWith(connectCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
                ),
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
            Effect.exit,
          );

          expect(exit._tag).toBe("Failure");
          expect(events).toEqual([]);
          expect(link.desired).toBe(false);
          expect(link.replaceRevoked).toBe(false);
        }),
    );

    it.effect(
      "t3 up --connect --lan rolls back replacement intent when writing service.env fails",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = true;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-env-write-fail-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          let writeAttempts = 0;
          const writeSpy = vi.spyOn(CliService, "writeServiceEnv").mockImplementation(() => {
            writeAttempts += 1;
            return Effect.fail(new Error("read-only service.env") as never);
          });
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when service.env write fails"),
                install: () => Effect.die("install should not run"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
            "--connect",
            "--lan",
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
            Effect.ensuring(Effect.sync(() => writeSpy.mockRestore())),
            Effect.exit,
          );

          expect(exit._tag).toBe("Failure");
          expect(writeAttempts).toBe(1);
          expect(link.replaceRevoked).toBe(false);
        }),
    );

    it.effect(
      "t3 up --connect preserves an existing link with an unconfirmed revocation mark when writing service.env fails",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = false;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-unconfirmed-rollback-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
            "user-owner",
          );
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
            "{}",
          );
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_LINK_REVOKED}.bin`,
            "true",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          const writeSpy = vi
            .spyOn(CliService, "writeServiceEnv")
            .mockImplementation(() => Effect.fail(new Error("read-only service.env") as never));
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when service.env write fails"),
                install: () => Effect.die("install should not run"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
            "--connect",
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
            Effect.ensuring(Effect.sync(() => writeSpy.mockRestore())),
            Effect.exit,
          );

          expect(exit._tag).toBe("Failure");
          // Must restore CLI intent without calling disconnectCloud on the existing stored link.
          expect(events).toEqual(["link"]);
          expect(link.desired).toBe(false);
          expect(link.replaceRevoked).toBe(false);
          expect(
            yield* fs.readFileString(`${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`),
          ).toBe("user-owner");
        }),
    );
  },
);

const ON_PREM_SERVICE_ENV = [
  "T3CODE_LAN=true",
  "T3CODE_RELAY_URL=http://10.0.0.5:8091",
  "T3CODE_SELF_HOSTED_RELAY=1",
  "RIPARIAN_AUTH_MODE=riparian",
  "RIPARIAN_AUTH_BASE_URL=http://10.0.0.5:8080",
  "T3CODE_CONNECT_ENDPOINT_URL=http://10.0.0.42:3773",
  "",
].join("\n");

it("treats a new server, relay or endpoint as a change that needs a new pairing", () => {
  const before = {
    T3CODE_RELAY_URL: "http://10.0.0.5:8091",
    RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080",
    T3CODE_CONNECT_ENDPOINT_URL: "http://10.0.0.42:3773",
  };
  expect(onPremSettingsChanged(before, before)).toBe(false);
  expect(
    onPremSettingsChanged({ ...before, RIPARIAN_AUTH_BASE_URL: "http://10.0.0.9:8080" }, before),
  ).toBe(true);
  expect(
    onPremSettingsChanged({ ...before, T3CODE_RELAY_URL: "http://10.0.0.9:8091" }, before),
  ).toBe(true);
  expect(
    onPremSettingsChanged(
      { ...before, T3CODE_CONNECT_ENDPOINT_URL: "http://10.0.0.43:3773" },
      before,
    ),
  ).toBe(true);
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect On-Prem",
  (it) => {
    const makeOnPremHost = (
      env: Record<string, string>,
      restartFails: boolean,
      connectOn: boolean,
      appLinked: boolean,
    ) =>
      Effect.gen(function* () {
        events.length = 0;
        link.desired = connectOn;
        link.mode = "managed";
        link.replaceRevoked = false;
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-onprem-test-" });
        yield* fs.writeFileString(`${baseDir}/service.env`, ON_PREM_SERVICE_ENV);
        if (appLinked) {
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          for (const [name, value] of [
            [CLOUD_LINKED_USER_ID, "usr_1"],
            [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "app-cred"],
            [RELAY_URL_SECRET, "http://10.0.0.5:8091"],
          ]) {
            yield* fs.writeFileString(`${baseDir}/userdata/secrets/${name}.bin`, value!);
          }
        }
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: true,
                current: true,
                unitPath: "/home/me/.config/systemd/user/t3code.service",
                logPath: "/home/me/.t3/userdata/logs/boot-service.log",
              }),
              withStopped: (operation) => operation,
              restart: Effect.sync(() => events.push("restart")).pipe(
                Effect.andThen(
                  restartFails
                    ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
                    : Effect.succeed("restarted" as const),
                ),
              ),
              install: () => Effect.die("an installed, current service is not reinstalled"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );
        /** Runs one command and returns the service.env it leaves. */
        const run = (command: "connect" | "connect --for" | "up --no-lan") =>
          (command !== "up --no-lan"
            ? Command.runWith(connectCommand, { version: packageJson.version })([
                "--base-dir",
                baseDir,
                ...(command === "connect" ? [] : ["--for", "me@example.com"]),
              ])
            : Command.runWith(upCommand, { version: packageJson.version })([
                "--base-dir",
                baseDir,
                "--no-lan",
              ])
          ).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
            Effect.exit,
            Effect.andThen(fs.readFileString(`${baseDir}/service.env`)),
          );
        return { baseDir, run };
      });
    const runOnPrem = (env: Record<string, string>, restartFails: boolean, connectOn = true) =>
      Effect.flatMap(makeOnPremHost(env, restartFails, connectOn, false), ({ run }) =>
        run("connect"),
      );

    const movedServer = {
      T3CODE_RELAY_URL: "http://10.0.0.9:8091",
      T3CODE_SELF_HOSTED_RELAY: "1",
      RIPARIAN_AUTH_MODE: "riparian",
      RIPARIAN_AUTH_BASE_URL: "http://10.0.0.9:8080",
      T3CODE_CONNECT_ENDPOINT_URL: "http://10.0.0.42:3773",
    };

    it.effect("signs in and pairs again when the server moves, and keeps it in service.env", () =>
      Effect.gen(function* () {
        const serviceEnv = yield* runOnPrem(movedServer, false);
        expect(events).toEqual(["link", "restart", "pair"]);
        expect(serviceEnv).toContain("RIPARIAN_AUTH_BASE_URL=http://10.0.0.9:8080");
        expect(serviceEnv).toContain("T3CODE_RELAY_URL=http://10.0.0.9:8091");
        expect(serviceEnv).toContain("RIPARIAN_AUTH_MODE=riparian");
      }),
    );

    it.effect("puts the old server back in service.env when the restart fails", () =>
      Effect.gen(function* () {
        const serviceEnv = yield* runOnPrem(movedServer, true);
        expect(events[0]).toBe("link");
        expect(serviceEnv).toBe(ON_PREM_SERVICE_ENV);
      }),
    );

    it.effect("changes nothing when the On-Prem settings are the same and Connect is on", () =>
      Effect.gen(function* () {
        const serviceEnv = yield* runOnPrem(
          {
            ...movedServer,
            T3CODE_RELAY_URL: "http://10.0.0.5:8091",
            RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080",
          },
          false,
        );
        expect(events).not.toContain("link");
        expect(serviceEnv).toBe(ON_PREM_SERVICE_ENV);
      }),
    );

    it.effect(
      "keeps an app-made link and its relay when LAN changes, until t3 connect moves it",
      () =>
        Effect.gen(function* () {
          const { run } = yield* makeOnPremHost(movedServer, false, false, true);
          expect(yield* run("up --no-lan")).toBe(
            ON_PREM_SERVICE_ENV.replace("T3CODE_LAN=true", "T3CODE_LAN=false"),
          );
          expect(events).toEqual(["restart"]);

          events.length = 0;
          const serviceEnv = yield* run("connect");
          expect(events).toEqual(["link", "restart", "pair"]);
          expect(serviceEnv).toContain("T3CODE_RELAY_URL=http://10.0.0.9:8091");
        }),
    );

    it.effect("moves the link when service.env already names the new relay", () =>
      Effect.gen(function* () {
        const { baseDir, run } = yield* makeOnPremHost(movedServer, false, false, true);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${baseDir}/service.env`,
          ON_PREM_SERVICE_ENV.replaceAll("10.0.0.5", "10.0.0.9"),
        );
        yield* run("connect");
        expect(events).toEqual(["link", "restart", "pair"]);
      }),
    );

    it.effect("keeps the working service.env when the new relay refuses a --for request", () =>
      Effect.gen(function* () {
        const { run } = yield* makeOnPremHost(movedServer, false, false, false);
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(async () => new Response("unavailable", { status: 503 }));
        yield* Effect.addFinalizer(() => Effect.sync(() => fetchMock.mockRestore()));
        expect(yield* run("connect --for")).toBe(ON_PREM_SERVICE_ENV);
        expect(String(fetchMock.mock.calls[0]?.[0])).toBe("http://10.0.0.9:8091/v1/host-requests");
        expect(events).toEqual([]);
      }),
    );

    it.effect("stops before any change when service.env holds an invalid relay URL", () =>
      Effect.gen(function* () {
        const { baseDir, run } = yield* makeOnPremHost({}, false, false, true);
        const fs = yield* FileSystem.FileSystem;
        const invalid = ON_PREM_SERVICE_ENV.replace("http://10.0.0.5:8091", "http://public.test");
        yield* fs.writeFileString(`${baseDir}/service.env`, invalid);
        expect(yield* run("up --no-lan")).toBe(invalid);
        expect(events).toEqual([]);
      }),
    );

    it.effect("reads the On-Prem settings from service.env in a fresh shell", () =>
      Effect.gen(function* () {
        // No On-Prem settings in this shell: service.env's are in effect, so setup
        // checks the On-Prem pairing, not a Cloudflare tunnel, and keeps them.
        const serviceEnv = yield* runOnPrem({}, false, false);
        expect(events).toEqual(["link", "restart", "pair"]);
        expect(serviceEnv).toBe(ON_PREM_SERVICE_ENV);
      }),
    );
  },
);
