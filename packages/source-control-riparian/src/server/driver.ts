/**
 * The Riparian driver: repository listing, lookup and creation through the `ra` CLI, which holds
 * the token. Riparian pull requests are not read in RA Code yet.
 *
 * @module source-control-riparian/server/driver
 */
import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";

import * as RiparianCli from "./RiparianCli.ts";
import * as RiparianSourceControlProvider from "./RiparianSourceControlProvider.ts";

const makeInstance = Effect.all({
  sourceControl: RiparianSourceControlProvider.make,
  discovery: RiparianSourceControlProvider.makeDiscovery,
  pullRequests: Effect.succeed(null),
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, RiparianCli.layer),
});
