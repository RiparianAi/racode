import {
  ServerNpmReleaseError,
  type ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

/**
 * RA Code never reads upstream's `t3` package: neither `npm view` nor registry.npmjs.org. Release
 * versions and migration heads come only from the signed Riparian update feed, so a client that
 * still asks gets a refusal and no request leaves the server.
 */
export const make = NpmRelease.of({
  get: Effect.fn("NpmRelease.get")(() =>
    Effect.fail(
      new ServerNpmReleaseError({
        reason: "RA Code reads releases only from its signed Riparian update feed, never npm.",
      }),
    ),
  ),
});

export const layer = Layer.succeed(NpmRelease, make);
