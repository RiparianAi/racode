import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  ADHOC_CODESIGN_OUTPUT,
  DEVELOPER_ID_CODESIGN_OUTPUT,
  makeCodesignSpawner,
} from "../updates/updatesTestHarness.ts";
import {
  isAdHocOrUnsignedCodesignOutput,
  probeMacBundleRequiresManualUpdates,
  resolveMacAppBundlePath,
} from "./macCodeSignature.ts";

const BUNDLE = "/Applications/RA Code.app";
const RESOURCES = `${BUNDLE}/Contents/Resources`;

describe("resolveMacAppBundlePath", () => {
  it.effect("finds only the .app that holds the resources folder", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      for (const bundle of [
        BUNDLE,
        "/Applications/RA Code On-Prem.app",
        "/private/var/folders/ab/T/AppTranslocation/0A1B-2C3D/d/RA Code.app",
      ]) {
        assert.equal(resolveMacAppBundlePath(`${bundle}/Contents/Resources`, path), bundle);
      }
      for (const other of ["/missing/resources", "/opt/RA Code/Contents/Resources", BUNDLE]) {
        assert.isNull(resolveMacAppBundlePath(other, path), other);
      }
    }).pipe(Effect.provide(NodePath.layer)),
  );
});

describe("isAdHocOrUnsignedCodesignOutput", () => {
  const unsigned = `${BUNDLE}: code object is not signed at all\n`;
  const appleSigned = [
    "Executable=/System/Applications/Calculator.app/Contents/MacOS/Calculator",
    "Signature size=4202",
    "Authority=macOS Software Signing",
    "Authority=Apple Root CA",
    "TeamIdentifier=not set",
  ].join("\n");

  it.each([
    ["ad-hoc", 0, ADHOC_CODESIGN_OUTPUT, BUNDLE, true],
    ["unsigned", 1, unsigned, BUNDLE, true],
    ["Developer ID", 0, DEVELOPER_ID_CODESIGN_OUTPUT, BUNDLE, false],
    ["Apple", 0, appleSigned, BUNDLE, false],
    [
      "Developer ID in a path that spells out an ad-hoc signature",
      0,
      `Executable=/tmp/x\nSignature=adhoc\n.app/Contents/MacOS/A\n${DEVELOPER_ID_CODESIGN_OUTPUT}`,
      "/tmp/x\nSignature=adhoc\n.app",
      false,
    ],
    [
      "a missing app named like the unsigned message",
      1,
      "/tmp/code object is not signed.app: No such file or directory\n",
      "/tmp/code object is not signed.app",
      false,
    ],
    ["another path's unsigned message", 1, unsigned, "/Applications/Other.app", false],
    ["an ad-hoc line from a failed run", 1, "Signature=adhoc\n", BUNDLE, false],
    ["an unknown error", 1, `${BUNDLE}: internal error in Code Signing subsystem\n`, BUNDLE, false],
    [
      "an unsigned line beside an internal error",
      1,
      `${unsigned}${BUNDLE}: internal error in Code Signing subsystem\n`,
      BUNDLE,
      false,
    ],
    ["no output", 0, "", BUNDLE, false],
  ] as const)("reads %s", (_name, exitCode, output, bundlePath, expected) => {
    assert.equal(isAdHocOrUnsignedCodesignOutput(exitCode, output, bundlePath), expected);
  });
});

describe("probeMacBundleRequiresManualUpdates", () => {
  const probe = (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    resourcesPath: string = RESOURCES,
  ) =>
    probeMacBundleRequiresManualUpdates(resourcesPath).pipe(
      Effect.provide(
        Layer.merge(
          NodePath.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );

  it.effect("runs codesign on the bundle and reads its answer", () =>
    Effect.gen(function* () {
      const commands: string[][] = [];
      const onSpawn = (command: string, args: ReadonlyArray<string>) => {
        commands.push([command, ...args]);
      };
      assert.isTrue(yield* probe(makeCodesignSpawner({ output: ADHOC_CODESIGN_OUTPUT, onSpawn })));
      assert.isFalse(yield* probe(makeCodesignSpawner({ output: DEVELOPER_ID_CODESIGN_OUTPUT })));
      assert.deepEqual(commands, [["/usr/bin/codesign", "-dvv", "--", BUNDLE]]);
    }),
  );

  it.effect("never runs codesign outside a .app", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() => Effect.die("unexpected spawn"));
      assert.isFalse(yield* probe(spawner, "/missing/resources"));
    }),
  );

  it.effect("keeps automatic updates when codesign can't start or never exits", () =>
    Effect.gen(function* () {
      const missing = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            module: "ChildProcess",
            method: "spawn",
            _tag: "NotFound",
            pathOrDescriptor: "/usr/bin/codesign",
          }),
        ),
      );
      assert.isFalse(yield* probe(missing));

      const hung = yield* probe(
        makeCodesignSpawner({ output: ADHOC_CODESIGN_OUTPUT, exitCode: Effect.never }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      assert.isFalse(yield* Fiber.join(hung));
    }),
  );
});
