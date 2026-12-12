import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { parseRiparianEdition, type RiparianEdition } from "@t3tools/shared/riparianEdition";

/** Each bundle a build writes names the edition it was built as. */
export const RIPARIAN_EDITION_STAMP = "riparian-edition.json";

export function formatRiparianEditionStamp(edition: RiparianEdition): string {
  return `${JSON.stringify({ edition })}\n`;
}

/** Stamps a build output that can't carry the stamp as a bundle asset, such as the `t3` executable. */
export const writeRiparianEditionStamp = Effect.fn("writeRiparianEditionStamp")(function* (
  dir: string,
  edition: RiparianEdition,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(
    path.join(dir, RIPARIAN_EDITION_STAMP),
    formatRiparianEditionStamp(edition),
  );
});

/**
 * Reads a bundle's edition stamp. A bundle without one predates editions and is Cloud; anything
 * unreadable or unknown is `null`, which never matches.
 */
export function parseRiparianEditionStamp(text: string | undefined): RiparianEdition | null {
  if (text === undefined) return "cloud";
  try {
    const parsed: unknown = JSON.parse(text);
    const edition =
      parsed && typeof parsed === "object" && "edition" in parsed ? parsed.edition : undefined;
    return typeof edition === "string" ? parseRiparianEdition(edition) : null;
  } catch {
    return null;
  }
}

const CLERK_MODULE =
  /(?:^|[\\/])node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?@clerk[\\/]/u;

/** Source-map module paths that come from a Clerk package. */
export function findClerkSourceModules(sources: ReadonlyArray<string | null>): string[] {
  return sources.filter((source): source is string => !!source && CLERK_MODULE.test(source));
}

/** Text a Clerk or Turnstile client leaves in a bundle: its packages and its hosts. */
const CLOUD_ONLY_RUNTIME_REFERENCES = [
  /["'`]@clerk\/[a-z-]+/u,
  /clerk\.accounts\.dev/u,
  /challenges\.cloudflare\.com/u,
  /__clerk_internal_electron/u,
] as const;

/** The Cloud-only references a bundle file contains. */
export function findCloudOnlyRuntimeReferences(code: string): string[] {
  return CLOUD_ONLY_RUNTIME_REFERENCES.flatMap((pattern) => {
    const match = pattern.exec(code);
    return match ? [match[0]] : [];
  });
}

/** Staged dependency names an On-Prem package must not install. */
export function findClerkDependencies(dependencies: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(dependencies).filter((name) => name.startsWith("@clerk/"));
}
