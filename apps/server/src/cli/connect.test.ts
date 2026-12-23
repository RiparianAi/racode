// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the Node HTTP boundary.
// oxlint-disable t3code/no-mock-soup-in-tests -- pre-existing Riparian fork tests using Layer.mock
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_CLI_DESIRED_LINK_SECRET,
  CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET,
} from "../cloud/CliState.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  acquireRelayClientForLink,
  disconnectCloud,
  linkEnvironmentForConnect,
  readOnPremPairing,
  waitForOnPremPairing,
} from "./connect.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { HttpClient } from "effect/http";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts";

const managedExecutable = {
  status: "available",
  executablePath: "/tmp/cloudflared",
  source: "managed",
  version: RelayClient.CLOUDFLARED_VERSION,
} as const;

it.effect("does not install the relay client when the user declines the managed download", () =>
  Effect.gen(function* () {
    let installCalls = 0;
    const result = yield* acquireRelayClientForLink(
      {
        resolve: Effect.succeed({
          status: "missing",
          version: RelayClient.CLOUDFLARED_VERSION,
        }),
        install: Effect.sync(() => {
          installCalls += 1;
          return managedExecutable;
        }),
        installWithProgress: () =>
          Effect.sync(() => {
            installCalls += 1;
            return managedExecutable;
          }),
        pruneManagedVersions: Effect.void,
      },
      () => Effect.succeed(false),
      () => Effect.void,
    );

    assert.isTrue(Option.isNone(result));
    assert.equal(installCalls, 0);
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect unlink and status",
  (it) => {
    const runConnect = (
      recordedPid: number,
      options?: {
        readonly portFreed?: boolean;
        readonly command?: "unlink" | "status";
        readonly linkMode?: "managed" | "publish_only";
        /** Linked from desktop, web, or mobile: no CLI-desired link is stored. */
        readonly linkedByApp?: boolean;
      },
    ) =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const warnings: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((request, response) => {
              requests.push(`${request.method} ${request.url}`);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ ok: true, endpointRuntimeStatus: null }));
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) => Effect.sync(() => listening.close()),
        );
        const address = server.address();
        if (address === null || typeof address === "string") {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }
        if (options?.portFreed) {
          yield* Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          });
        }

        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-unlink-test-" });
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        });
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: { ...state, pid: recordedPid },
        });
        if (options?.command === "status") {
          // Status asks the server for reachability only for a managed link.
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* options.linkedByApp
            ? Effect.all([
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
                  "user_app_linked",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
                  "{}",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
                  "relay_credential",
                ),
              ])
            : fs.writeFileString(
                `${baseDir}/userdata/secrets/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`,
                options.linkMode ?? "managed",
              );
        }

        yield* runCliWith(["connect", options?.command ?? "unlink", "--base-dir", baseDir], {
          version: "0.0.0",
          cloudEnabled: true,
        }).pipe(
          // TestConsole has no reader for Console.warn.
          Effect.updateService(Console.Console, (console) => ({
            ...console,
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          })),
        );

        return { baseDir, requests, warnings, printed: (yield* TestConsole.logLines).join("\n") };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
            FetchHttpClient.layer,
          ),
        ),
      );

    // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
    const deadPid = 4_194_305;

    it.effect("does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid);

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid, { command: "status" });

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status asks a running server to check reachability", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(process.pid, { command: "status" });

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
      }),
    );

    it.effect("asks a running server to stop its tunnel", () =>
      Effect.gen(function* () {
        const { baseDir, requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
        const { command } = yield* resolveHostCliCommand("connect login", ["--base-dir", baseDir]);
        assert.include(warnings.join("\n"), command);
      }),
    );

    it.effect(
      "surfaces local revocation failure when disconnectCloud cannot clear SQLite access",
      () =>
        Effect.gen(function* () {
          const warnings: Array<string> = [];
          const result = yield* disconnectCloud({
            baseDir: Option.none(),
            clearAuthorization: false,
          }).pipe(
            Effect.updateService(Console.Console, (console) => ({
              ...console,
              warn: (...args: ReadonlyArray<unknown>) => {
                warnings.push(args.join(" "));
              },
            })),
          );
          const printed = (yield* TestConsole.logLines).join("\n");

          assert.equal(result.status, "failed");
          assert.notInclude(printed, "T3 Connect is disabled locally.");
          assert.include(
            warnings.join("\n"),
            "local cloud-connect sessions or credentials could not be revoked",
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-disconnect-fail-test-" }),
              Layer.mock(ServerSecretStore.ServerSecretStore)({
                get: () => Effect.succeedNone,
                set: () => Effect.void,
                remove: () => Effect.void,
              }),
              Layer.mock(CliTokenManager.CloudCliTokenManager)({
                getExisting: Effect.succeedNone,
              }),
              Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env_cli")),
              }),
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                revokeCloudConnectAccess: () =>
                  Effect.fail(
                    new EnvironmentAuth.ServerAuthSessionRevocationError({
                      cause: new Error("database locked"),
                    }),
                  ),
              }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unused")),
              ),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        ),
    );

    it.effect.each(["unlink", "logout"] as const)(
      "connect %s sets a non-zero exit code when local revocation fails",
      (subcommand) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: `t3-connect-${subcommand}-exit-test-`,
          });
          const dbPath = `${baseDir}/userdata/statev2.sqlite`;
          yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
          const dbLayer = AuthSessions.layer.pipe(
            Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
          );
          yield* Effect.gen(function* () {
            const sessions = yield* AuthSessions.AuthSessionRepository;
            const sql = yield* SqlClient.SqlClient;
            yield* sessions.create({
              sessionId: AuthSessionId.make(`sess_${subcommand}_fail`),
              subject: "cloud-connect",
              scopes: ["orchestration:read"],
              method: "bearer-access-token",
              client: {
                label: "Cloud Connect",
                ipAddress: null,
                userAgent: null,
                deviceType: "desktop",
                os: null,
                browser: null,
              },
              issuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
              expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
            });
            yield* sql`CREATE TRIGGER fail_auth_session_revoke BEFORE UPDATE ON auth_sessions BEGIN SELECT RAISE(ABORT, 'simulated sqlite failure'); END`;
          }).pipe(Effect.provide(dbLayer));

          const warnings: Array<string> = [];
          const previousExitCode = process.exitCode;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              process.exitCode = undefined;
            }),
            () =>
              Effect.sync(() => {
                process.exitCode = previousExitCode;
              }),
          );

          yield* runCliWith(["connect", subcommand, "--base-dir", baseDir], {
            version: "0.0.0",
            cloudEnabled: true,
          }).pipe(
            Effect.updateService(Console.Console, (console) => ({
              ...console,
              warn: (...args: ReadonlyArray<unknown>) => {
                warnings.push(args.join(" "));
              },
            })),
          );

          const exitCode = process.exitCode;
          const printed = (yield* TestConsole.logLines).join("\n");

          assert.equal(exitCode, 1);
          assert.notInclude(printed, "T3 Connect is disabled locally.");
          assert.include(
            warnings.join("\n"),
            "local cloud-connect sessions or credentials could not be revoked",
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
              FetchHttpClient.layer,
            ),
          ),
        ),
    );

    it.effect.each([false, true] as const)(
      "linkEnvironmentForConnect preserves owner and records replacement intent when stored link has no confirmed revocation (unconfirmedMark=%s)",
      (unconfirmedMark) =>
        Effect.gen(function* () {
          const secrets = new Map<string, Uint8Array>([
            [CLOUD_LINKED_USER_ID, new TextEncoder().encode("user-owner")],
            [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("old-cred")],
            ...(unconfirmedMark
              ? ([[CLOUD_LINK_REVOKED, new TextEncoder().encode("true")]] as const)
              : []),
          ]);
          const result = yield* linkEnvironmentForConnect({
            headless: true,
            publishOnly: true,
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ServerSecretStore.ServerSecretStore)({
                  get: (key) => Effect.succeed(Option.fromUndefinedOr(secrets.get(key))),
                  set: (key, value) =>
                    Effect.sync(() => {
                      secrets.set(key, value);
                    }),
                  remove: (key) =>
                    Effect.sync(() => {
                      secrets.delete(key);
                    }),
                }),
                Layer.mock(CliTokenManager.CloudCliTokenManager)({
                  getExisting: Effect.succeedSome({
                    accessToken: "cli-token",
                    refreshToken: "refresh-token",
                    expiresAtEpochMs: Date.UTC(2099, 0, 1),
                    identity: "user@example.test",
                  }),
                }),
                Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                  revokeCloudConnectAccess: () => Effect.void,
                }),
                Layer.mock(RelayClient.RelayClient)({}),
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make(() => Effect.die("unused")),
                ),
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );

          assert.deepEqual(result, { identity: "user@example.test" });
          assert.equal(new TextDecoder().decode(secrets.get(CLOUD_LINKED_USER_ID)), "user-owner");
          assert.isTrue(secrets.has(CLOUD_CLI_DESIRED_LINK_SECRET));
          assert.isTrue(secrets.has(CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET));
        }),
    );
  },
);

const ON_PREM_ENV = {
  RIPARIAN_AUTH_MODE: "riparian",
  RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080",
  T3CODE_RELAY_URL: "http://10.0.0.5:8091",
  T3CODE_SELF_HOSTED_RELAY: "1",
};

const encode = (value: string) => new TextEncoder().encode(value);

const memorySecretStore = (secrets: Map<string, Uint8Array>) =>
  Layer.mock(ServerSecretStore.ServerSecretStore)({
    get: (key) => Effect.succeed(Option.fromUndefinedOr(secrets.get(key))),
    set: (key, value) => Effect.sync(() => void secrets.set(key, value)),
    remove: (key) => Effect.sync(() => void secrets.delete(key)),
  });

const onPremLinkLayer = (secrets: Map<string, Uint8Array>, env: Record<string, string>) =>
  Layer.mergeAll(
    memorySecretStore(secrets),
    Layer.mock(CliTokenManager.CloudCliTokenManager)({
      getExisting: Effect.succeedSome({
        accessToken: "relay-jwt",
        refreshToken: "rip_drt_1",
        expiresAtEpochMs: Date.UTC(2099, 0, 1),
        identity: "owner@acme.local",
      }),
    }),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({ revokeCloudConnectAccess: () => Effect.void }),
    // Any use of the Cloudflare relay client fails the test.
    Layer.mock(RelayClient.RelayClient)({}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unused")),
    ),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
    Layer.fresh(TestConsole.layer),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("t3 connect On-Prem", (it) => {
  it.effect("links without installing cloudflared, and warns when no LAN/VPN endpoint is set", () =>
    Effect.gen(function* () {
      const secrets = new Map<string, Uint8Array>();
      const warned = yield* Effect.gen(function* () {
        const result = yield* linkEnvironmentForConnect({ headless: true });
        assert.deepEqual(result, { identity: "owner@acme.local" });
        return (yield* TestConsole.warnLines).join("\n");
      }).pipe(Effect.provide(onPremLinkLayer(secrets, ON_PREM_ENV)));
      assert.include(warned, "T3CODE_CONNECT_ENDPOINT_URL is not set");
      assert.isTrue(secrets.has(CLOUD_CLI_DESIRED_LINK_SECRET));

      const quiet = yield* Effect.gen(function* () {
        yield* linkEnvironmentForConnect({ headless: true });
        return (yield* TestConsole.warnLines).join("\n");
      }).pipe(
        Effect.provide(
          onPremLinkLayer(new Map(), {
            ...ON_PREM_ENV,
            T3CODE_CONNECT_ENDPOINT_URL: "http://10.0.0.42:3773",
          }),
        ),
      );
      assert.notInclude(quiet, "T3CODE_CONNECT_ENDPOINT_URL");
    }),
  );

  it.effect("counts only a current, unrevoked link to the configured relay as paired", () =>
    Effect.gen(function* () {
      const linked = (relayUrl: string, credential = "cred-new", revoked = false) =>
        new Map<string, Uint8Array>([
          [CLOUD_LINKED_USER_ID, encode("usr_1")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode(credential)],
          [RELAY_URL_SECRET, encode(relayUrl)],
          ...(revoked ? ([[CLOUD_LINK_REVOKED, encode("true")]] as const) : []),
        ]);
      const check = (
        secrets: Map<string, Uint8Array>,
        previous?: string | null,
        env: Record<string, string> = ON_PREM_ENV,
      ) =>
        readOnPremPairing(previous).pipe(
          Effect.provide(
            Layer.mergeAll(
              memorySecretStore(secrets),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
            ),
          ),
        );
      assert.equal(yield* check(new Map()), "not-linked");
      assert.equal(yield* check(linked("http://10.0.0.5:8091/")), "paired");
      assert.equal(yield* check(linked("http://10.0.0.5:8091", "cred", true)), "revoked");
      assert.equal(yield* check(linked("http://10.0.0.9:8091")), "other-relay");
      // A link from before `t3 connect` isn't the new pairing.
      assert.equal(yield* check(linked("http://10.0.0.5:8091", "cred-old"), "cred-old"), "stale");
      assert.equal(yield* check(linked("http://10.0.0.5:8091", "cred-new"), "cred-old"), "paired");

      // A desktop-made link has no configured relay to compare with.
      const checkUnset = (secrets: Map<string, Uint8Array>) =>
        check(secrets, undefined, { RIPARIAN_AUTH_MODE: "riparian" });
      assert.equal(yield* checkUnset(linked("http://10.0.0.5:8091")), "paired");
      assert.equal(yield* checkUnset(linked("http://10.0.0.5:8091", "cred", true)), "revoked");
      assert.equal(yield* checkUnset(linked("not a url")), "not-linked");
    }),
  );

  it.effect("fails setup when the server never pairs with the relay", () =>
    Effect.gen(function* () {
      const fiber = yield* waitForOnPremPairing("cred-old").pipe(
        Effect.provide(
          Layer.mergeAll(
            memorySecretStore(
              new Map([
                [CLOUD_LINKED_USER_ID, encode("usr_1")],
                [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("cred-old")],
                [RELAY_URL_SECRET, encode("http://10.0.0.5:8091")],
              ]),
            ),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: ON_PREM_ENV })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(70));
      yield* Fiber.join(fiber);
      assert.equal(process.exitCode, 1);
      process.exitCode = 0;
    }),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect On-Prem without CLI sign-in settings",
  (it) => {
    const DESKTOP_LINK = {
      [CLOUD_LINKED_USER_ID]: "usr_1",
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET]: "relay-cred",
      [RELAY_URL_SECRET]: "http://10.0.0.5:8091",
    };

    const runOnPrem = (
      args: ReadonlyArray<string>,
      options?: {
        readonly env?: Record<string, string>;
        readonly secrets?: Readonly<Record<string, string>>;
      },
    ) =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-onprem-cli-" });
        const secretsDir = `${baseDir}/userdata/secrets`;
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        for (const [name, value] of Object.entries(options?.secrets ?? {})) {
          yield* fs.writeFileString(`${secretsDir}/${name}.bin`, value);
        }
        const exit = yield* runCliWith(["connect", ...args, "--base-dir", baseDir], {
          version: "0.0.0",
          cloudEnabled: true,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requests.push(request.url);
              return Effect.die("unexpected request");
            }),
          ),
          Effect.exit,
        );
        return {
          exit,
          requests,
          printed: (yield* TestConsole.logLines).join("\n"),
          warned: (yield* TestConsole.warnLines).join("\n"),
          secretFiles: yield* fs.readDirectory(secretsDir),
        };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { RIPARIAN_AUTH_MODE: "riparian", ...options?.env } }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

    it.effect.each([{}, { RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080" }])(
      "status reports a desktop-made link as paired: %j",
      (env) =>
        Effect.gen(function* () {
          const text = yield* runOnPrem(["status"], { env, secrets: DESKTOP_LINK });
          assert.isTrue(Exit.isSuccess(text.exit));
          assert.include(text.printed, "Environment link: provisioned");
          assert.include(text.printed, "Paired with the On-Prem relay · http://10.0.0.5:8091");

          const json = yield* runOnPrem(["status", "--json"], { env, secrets: DESKTOP_LINK });
          const status = JSON.parse(json.printed) as Record<string, unknown>;
          assert.deepInclude(status, {
            desired: true,
            authenticated: true,
            linked: true,
            onPremPairing: "paired",
            relayUrl: "http://10.0.0.5:8091",
            relayClient: null,
          });
        }),
    );

    it.effect("status succeeds on a host that was never linked", () =>
      Effect.gen(function* () {
        const { printed } = yield* runOnPrem(["status", "--json"]);
        assert.deepInclude(JSON.parse(printed) as Record<string, unknown>, {
          desired: false,
          authenticated: false,
          linked: false,
          onPremPairing: null,
        });
      }),
    );

    it.effect("status calls a link with no stored relay URL incomplete, not provisioned", () =>
      Effect.gen(function* () {
        const { [RELAY_URL_SECRET]: _relayUrl, ...secrets } = DESKTOP_LINK;
        const { printed } = yield* runOnPrem(["status"], { secrets });
        assert.include(printed, "Environment link: pairing incomplete");
        assert.include(printed, "Not paired with the On-Prem relay yet.");
      }),
    );

    it.effect("unlink disables a desktop-made link, and says the relay record remains", () =>
      Effect.gen(function* () {
        const result = yield* runOnPrem(["unlink"], { secrets: DESKTOP_LINK });
        assert.isTrue(Exit.isSuccess(result.exit));
        assert.include(result.printed, "T3 Connect is disabled locally.");
        assert.include(result.warned, "The relay-side environment record was not revoked.");
        assert.notInclude(result.secretFiles, `${CLOUD_LINKED_USER_ID}.bin`);
      }),
    );

    it.effect.each([
      {},
      { RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080" },
      { T3CODE_RELAY_URL: "http://10.0.0.5:8091" },
    ])("logout warns that a saved sign-in may remain when a URL is missing: %j", (env) =>
      Effect.gen(function* () {
        const { exit, printed, warned, secretFiles } = yield* runOnPrem(["logout"], {
          env,
          secrets: { ...DESKTOP_LINK, "riparian-cli-oauth-token-a": "riparian" },
        });
        assert.isTrue(Exit.isSuccess(exit));
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(printed, "Signed out of T3 Connect locally.");
        assert.include(warned, "RIPARIAN_AUTH_BASE_URL");
        assert.include(warned, "T3CODE_RELAY_URL");
        assert.include(warned, "connect logout");
        assert.notInclude(secretFiles, `${CLOUD_LINKED_USER_ID}.bin`);
        assert.include(secretFiles, "riparian-cli-oauth-token-a.bin");
      }),
    );

    it.effect.each([
      { ...ON_PREM_ENV, RIPARIAN_AUTH_BASE_URL: "http://public.example.com" },
      { ...ON_PREM_ENV, T3CODE_RELAY_URL: "http://public.example.com" },
    ])("logout fails, and keeps stored sign-ins, on an invalid URL: %j", (env) =>
      Effect.gen(function* () {
        const { exit, printed, warned, secretFiles } = yield* runOnPrem(["logout"], {
          env,
          secrets: { "cloud-cli-oauth-token": "clerk", "riparian-cli-oauth-token-a": "riparian" },
        });
        assert.instanceOf(
          Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
          CliTokenManager.CloudCliCredentialRemovalError,
        );
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.include(warned, "Could not revoke the relay-side environment record.");
        assert.notInclude(printed, "Signed out");
        assert.notInclude(warned, "removed locally");
        assert.includeMembers(secretFiles, [
          "cloud-cli-oauth-token.bin",
          "riparian-cli-oauth-token-a.bin",
        ]);
      }),
    );

    it.effect("publish asks an unlinked host to sign in", () =>
      Effect.gen(function* () {
        const { exit, printed } = yield* runOnPrem(["publish"]);
        assert.isTrue(Exit.isSuccess(exit));
        assert.include(printed, "connect login");
      }),
    );

    it.effect("login fails before device authorization when the relay URL is missing", () =>
      Effect.gen(function* () {
        const { exit, printed, requests } = yield* runOnPrem(["login", "--headless"], {
          env: { RIPARIAN_AUTH_BASE_URL: "http://10.0.0.5:8080" },
        });
        assert.isTrue(Exit.isFailure(exit));
        assert.include(String(exit), "T3CODE_RELAY_URL");
        assert.notInclude(printed, "expired");
        assert.lengthOf(requests, 0);
      }),
    );
  },
);
