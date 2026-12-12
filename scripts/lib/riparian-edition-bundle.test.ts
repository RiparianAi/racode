import { describe, expect, it } from "vite-plus/test";

import {
  findClerkDependencies,
  findClerkSourceModules,
  findCloudOnlyRuntimeReferences,
  parseRiparianEditionStamp,
} from "./riparian-edition-bundle.ts";

describe("riparian edition bundle checks", () => {
  it("reads edition stamps and treats an unstamped bundle as Cloud", () => {
    expect(parseRiparianEditionStamp('{"edition":"onprem"}\n')).toBe("onprem");
    expect(parseRiparianEditionStamp('{"edition":"cloud"}')).toBe("cloud");
    expect(parseRiparianEditionStamp(undefined)).toBe("cloud");
    expect(parseRiparianEditionStamp('{"edition":"enterprise"}')).toBeNull();
    expect(parseRiparianEditionStamp("not json")).toBeNull();
  });

  it("finds Clerk modules in source maps, nested pnpm or hoisted", () => {
    expect(
      findClerkSourceModules([
        "../src/main.ts",
        "../../../node_modules/.pnpm/@clerk+electron@0.1.25/node_modules/@clerk/electron/dist/esm/index.js",
        "../node_modules/@clerk/clerk-js/dist/clerk.mjs",
        null,
        "../src/riparian/clerkMainBridge.onprem.ts",
      ]),
    ).toEqual([
      "../../../node_modules/.pnpm/@clerk+electron@0.1.25/node_modules/@clerk/electron/dist/esm/index.js",
      "../node_modules/@clerk/clerk-js/dist/clerk.mjs",
    ]);
  });

  it("finds Clerk and Turnstile references in bundle code", () => {
    expect(findCloudOnlyRuntimeReferences('const x = require("@clerk/electron");')).toEqual([
      '"@clerk/electron',
    ]);
    expect(
      findCloudOnlyRuntimeReferences(
        "script-src https://challenges.cloudflare.com; clerk.accounts.dev",
      ),
    ).toEqual(["clerk.accounts.dev", "challenges.cloudflare.com"]);
    expect(findCloudOnlyRuntimeReferences("function DesktopClerk() { return 'clerk'; }")).toEqual(
      [],
    );
  });

  it("finds staged Clerk dependencies", () => {
    expect(
      findClerkDependencies({ "@clerk/electron-passkeys": "1.0.0", "@napi-rs/keyring": "1.0.0" }),
    ).toEqual(["@clerk/electron-passkeys"]);
  });
});
