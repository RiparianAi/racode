import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The running `.app`, or `null` when `resourcesPath` is not inside one. */
export function resolveMacAppBundlePath(resourcesPath: string, path: Path.Path): string | null {
  const contentsPath = path.dirname(resourcesPath);
  const bundlePath = path.dirname(contentsPath);
  const bundleName = path.basename(bundlePath);
  return path.basename(resourcesPath) === "Resources" &&
    path.basename(contentsPath) === "Contents" &&
    bundleName.endsWith(".app") &&
    bundleName !== ".app"
    ? bundlePath
    : null;
}

/**
 * Whether `codesign -dvv` positively reports an ad-hoc or unsigned bundle. `codesign` echoes the
 * bundle path, which can hold newlines, so any sign of a real certificate wins and every unclear
 * result is `false`: a signed build must keep its automatic updates.
 */
export function isAdHocOrUnsignedCodesignOutput(
  exitCode: number,
  output: string,
  bundlePath: string,
): boolean {
  if (/^(?:Authority|Signature size)=/mu.test(output)) return false;
  if (exitCode === 0) return /^Signature=adhoc$/mu.test(output);
  return output
    .split(/\r?\n/u)
    .some((line) => line.trim() === `${bundlePath}: code object is not signed at all`);
}

/** Squirrel.Mac can't update an ad-hoc signed or unsigned app, so those builds update by hand. */
export const probeMacBundleRequiresManualUpdates = Effect.fn(
  "desktop.riparian.probeMacBundleRequiresManualUpdates",
)(function* (resourcesPath: string) {
  const bundlePath = resolveMacAppBundlePath(resourcesPath, yield* Path.Path);
  if (bundlePath === null) return false;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("/usr/bin/codesign", ["-dvv", "--", bundlePath], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "500 millis",
        }),
      );
      const [output, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return isAdHocOrUnsignedCodesignOutput(exitCode, output, bundlePath);
    }),
  ).pipe(
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => false),
  );
});
