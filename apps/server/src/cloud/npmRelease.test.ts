import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";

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
            Layer.mock(ProcessRunner.ProcessRunner, {
              run: () => Effect.die("a lookup must not spawn npm"),
            }),
          ),
        ),
      ),
    ),
  ),
);
