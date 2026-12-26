import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import * as ProcessRunner from "../processRunner.ts";
import * as NpmRelease from "./npmRelease.ts";

it.effect("never runs npm or reaches registry.npmjs.org", () =>
  Effect.gen(function* () {
    const npmRelease = yield* NpmRelease.NpmRelease;
    for (const spec of ["latest", "nightly", "1.2.3"]) {
      const error = yield* npmRelease.get({ spec } as never).pipe(Effect.flip);
      expect(error.reason).toContain("never npm");
    }
  }).pipe(
    Effect.provide(
      NpmRelease.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("a lookup must not reach the npm registry")),
            ),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- RA Code lookups must fail loudly if they ever spawn npm.
            Layer.mock(ProcessRunner.ProcessRunner, {
              run: () => Effect.die("a lookup must not spawn npm"),
            }),
          ),
        ),
      ),
    ),
  ),
);
