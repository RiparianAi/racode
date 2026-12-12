import { describe, expect, it } from "vite-plus/test";

import {
  isAllowedUpdateFeedUrl,
  PROD_CLOUD_UPDATE_FEED_BASE_URL,
  resolveRiparianCliFeedUrl,
  resolveRiparianDesktopFeedUrl,
  STAGE_CLOUD_UPDATE_FEED_BASE_URL,
} from "./riparianUpdateFeed.ts";

const UPSTREAM_FEEDS = [
  "https://github.com/pingdotgg/t3code/releases/download",
  "https://api.github.com/repos/pingdotgg/t3code/releases",
  "https://raw.githubusercontent.com/pingdotgg/t3code/main",
  "https://t3.codes/releases",
  "https://cdn.t3.codes/releases",
  "https://registry.npmjs.org/t3",
];

describe("resolveRiparianDesktopFeedUrl", () => {
  it("serves Cloud Stable and Nightly from their channel folders", () => {
    expect(STAGE_CLOUD_UPDATE_FEED_BASE_URL).toBe("https://app.riparianai.dev/releases/t3code");
    expect(PROD_CLOUD_UPDATE_FEED_BASE_URL).toBe("https://app.riparian.ai/releases/t3code");
    const cloud = { edition: "cloud", allowNightly: true } as const;
    expect(resolveRiparianDesktopFeedUrl({ ...cloud, channel: "latest" })).toBe(
      `${STAGE_CLOUD_UPDATE_FEED_BASE_URL}/stable`,
    );
    expect(resolveRiparianDesktopFeedUrl({ ...cloud, channel: "nightly" })).toBe(
      `${STAGE_CLOUD_UPDATE_FEED_BASE_URL}/nightly`,
    );
    expect(
      resolveRiparianDesktopFeedUrl({
        ...cloud,
        channel: "latest",
        bakedFeedUrl: `${PROD_CLOUD_UPDATE_FEED_BASE_URL}/`,
      }),
    ).toBe(`${PROD_CLOUD_UPDATE_FEED_BASE_URL}/stable`);
  });

  it("refuses Nightly on a Stable-only Cloud build and on On-Prem", () => {
    expect(() =>
      resolveRiparianDesktopFeedUrl({ edition: "cloud", allowNightly: false, channel: "nightly" }),
    ).toThrow(/only from the Stable channel/);
    expect(() =>
      resolveRiparianDesktopFeedUrl({
        edition: "onprem",
        allowNightly: true,
        channel: "nightly",
        serverUrl: "https://riparian.example.com",
      }),
    ).toThrow(/On-Prem updates only from the Stable channel/);
  });

  it("keeps a managed policy feed's channel without appending it twice, and refuses a conflict", () => {
    const input = { edition: "cloud", allowNightly: true, channel: "nightly" } as const;
    expect(
      resolveRiparianDesktopFeedUrl({
        ...input,
        policyFeedUrl: "https://mirror.example.com/racode/nightly/?token=abc",
      }),
    ).toBe("https://mirror.example.com/racode/nightly?token=abc");
    expect(() =>
      resolveRiparianDesktopFeedUrl({
        ...input,
        policyFeedUrl: "https://mirror.example.com/racode/stable",
      }),
    ).toThrow(/serves the stable channel, not nightly/);
  });

  it.each(UPSTREAM_FEEDS)("refuses the upstream feed %s", (feed) => {
    expect(() =>
      resolveRiparianDesktopFeedUrl({
        edition: "cloud",
        allowNightly: true,
        channel: "latest",
        policyFeedUrl: feed,
      }),
    ).toThrow(/upstream T3 Code or npm/);
  });

  it("refuses credentials, fragments, encoded separators and plain HTTP off loopback on Cloud", () => {
    const resolve = (policyFeedUrl: string) =>
      resolveRiparianDesktopFeedUrl({
        edition: "cloud",
        allowNightly: true,
        channel: "latest",
        policyFeedUrl,
      });
    expect(() => resolve("https://user:pw@mirror.example.com/feed")).toThrow(/credentials/);
    expect(() => resolve("https://mirror.example.com/feed#x")).toThrow(/fragment/);
    expect(() => resolve("https://mirror.example.com/a%2f..%2fb")).toThrow(/encoded/);
    expect(() => resolve("http://mirror.example.com/feed")).toThrow(/HTTPS/);
    expect(() => resolve("http://10.0.0.5/feed")).toThrow(/HTTPS/);
    expect(resolve("http://127.0.0.1:4000/feed")).toBe("http://127.0.0.1:4000/feed/stable");
    expect(() =>
      resolveRiparianDesktopFeedUrl({
        edition: "cloud",
        allowNightly: true,
        channel: "latest",
        bakedFeedUrl: "https://app.riparianai.dev/releases/t3code?x=1",
      }),
    ).toThrow(/query string/);
  });

  it("updates On-Prem only from its configured server, and makes no request without one", () => {
    const onprem = { edition: "onprem", allowNightly: false, channel: "latest" } as const;
    expect(resolveRiparianDesktopFeedUrl(onprem)).toBeNull();
    expect(resolveRiparianDesktopFeedUrl({ ...onprem, serverUrl: "not a url" })).toBeNull();
    expect(
      resolveRiparianDesktopFeedUrl({
        ...onprem,
        bakedFeedUrl: STAGE_CLOUD_UPDATE_FEED_BASE_URL,
        policyFeedUrl: "https://riparian.example.com/releases/t3code",
      }),
    ).toBeNull();
    expect(
      resolveRiparianDesktopFeedUrl({ ...onprem, serverUrl: "https://riparian.example.com/" }),
    ).toBe("https://riparian.example.com/releases/t3code");
    expect(
      resolveRiparianDesktopFeedUrl({ ...onprem, serverUrl: "http://192.168.1.20:8080" }),
    ).toBe("http://192.168.1.20:8080/releases/t3code");
    expect(
      resolveRiparianDesktopFeedUrl({
        ...onprem,
        serverUrl: "https://riparian.example.com",
        policyFeedUrl: "https://riparian.example.com/mirror/t3code",
      }),
    ).toBe("https://riparian.example.com/mirror/t3code");
    expect(() =>
      resolveRiparianDesktopFeedUrl({
        ...onprem,
        serverUrl: "https://riparian.example.com",
        policyFeedUrl: "https://elsewhere.example.com/releases/t3code",
      }),
    ).toThrow(/not on the configured Riparian server/);
  });
});

describe("resolveRiparianCliFeedUrl", () => {
  it("honors T3CODE_RELEASE_BASE_URL on Cloud without appending the channel twice", () => {
    const cloud = { edition: "cloud", allowNightly: true } as const;
    expect(resolveRiparianCliFeedUrl({ ...cloud, channel: "stable", env: {} })).toBe(
      `${STAGE_CLOUD_UPDATE_FEED_BASE_URL}/stable`,
    );
    expect(
      resolveRiparianCliFeedUrl({
        ...cloud,
        channel: "nightly",
        env: { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/t3code/nightly" },
      }),
    ).toBe("https://mirror.example.com/t3code/nightly");
    expect(() =>
      resolveRiparianCliFeedUrl({
        ...cloud,
        channel: "stable",
        env: { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/t3code/nightly" },
      }),
    ).toThrow(/serves the nightly channel, not stable/);
    expect(() =>
      resolveRiparianCliFeedUrl({
        ...cloud,
        channel: "stable",
        env: { T3CODE_RELEASE_BASE_URL: "https://github.com/pingdotgg/t3code/releases/download" },
      }),
    ).toThrow(/upstream/);
  });

  it("refuses Preview everywhere and Nightly on Prod Cloud", () => {
    expect(() =>
      resolveRiparianCliFeedUrl({
        edition: "cloud",
        allowNightly: true,
        channel: "preview",
        env: {},
      }),
    ).toThrow(/no preview update channel/);
    expect(() =>
      resolveRiparianCliFeedUrl({
        edition: "cloud",
        allowNightly: false,
        channel: "nightly",
        env: {},
        bakedFeedUrl: PROD_CLOUD_UPDATE_FEED_BASE_URL,
      }),
    ).toThrow(/only from the Stable channel/);
  });

  it("fails On-Prem closed without a server even when a mirror is inherited", () => {
    const onprem = { edition: "onprem", allowNightly: false, channel: "stable" } as const;
    expect(() =>
      resolveRiparianCliFeedUrl({
        ...onprem,
        env: { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/releases/t3code" },
      }),
    ).toThrow(/none is configured/);
    expect(
      resolveRiparianCliFeedUrl({ ...onprem, env: {}, serverUrl: "https://riparian.example.com" }),
    ).toBe("https://riparian.example.com/releases/t3code");
    expect(
      resolveRiparianCliFeedUrl({
        ...onprem,
        env: { T3CODE_RELEASE_BASE_URL: "https://riparian.example.com/releases/t3code/" },
        serverUrl: "https://riparian.example.com",
      }),
    ).toBe("https://riparian.example.com/releases/t3code");
    expect(() =>
      resolveRiparianCliFeedUrl({
        ...onprem,
        env: { T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/releases/t3code" },
        serverUrl: "https://riparian.example.com",
      }),
    ).toThrow(/not on the configured Riparian server/);
    expect(() =>
      resolveRiparianCliFeedUrl({
        ...onprem,
        channel: "nightly",
        env: {},
        serverUrl: "https://riparian.example.com",
      }),
    ).toThrow(/Stable channel/);
  });
});

describe("isAllowedUpdateFeedUrl", () => {
  const feed = "https://app.riparianai.dev/releases/t3code/stable";

  it("allows the feed folder and files under it", () => {
    expect(isAllowedUpdateFeedUrl(feed, feed)).toBe(true);
    expect(isAllowedUpdateFeedUrl(`${feed}/latest-mac.yml?noCache=1`, feed)).toBe(true);
    expect(isAllowedUpdateFeedUrl(`${feed}/RA-Code-1.2.3-arm64.zip`, `${feed}/`)).toBe(true);
  });

  it("blocks other origins, sibling prefixes, traversal and encoded separators", () => {
    expect(isAllowedUpdateFeedUrl("https://evil.example.com/releases/t3code/stable/x", feed)).toBe(
      false,
    );
    expect(isAllowedUpdateFeedUrl("http://app.riparianai.dev/releases/t3code/stable/x", feed)).toBe(
      false,
    );
    expect(
      isAllowedUpdateFeedUrl("https://app.riparianai.dev/releases/t3code/stable-evil/x", feed),
    ).toBe(false);
    expect(
      isAllowedUpdateFeedUrl("https://app.riparianai.dev/releases/t3code-evil/stable/x", feed),
    ).toBe(false);
    expect(
      isAllowedUpdateFeedUrl(
        "https://app.riparianai.dev/releases/t3code/stable/../nightly/x",
        feed,
      ),
    ).toBe(false);
    expect(
      isAllowedUpdateFeedUrl("https://app.riparianai.dev/releases/t3code/stable/%2e%2e/x", feed),
    ).toBe(false);
    expect(
      isAllowedUpdateFeedUrl("https://app.riparianai.dev/releases/t3code/stable/a%2Fb", feed),
    ).toBe(false);
    expect(isAllowedUpdateFeedUrl(`${feed}/x`, null)).toBe(false);
    expect(isAllowedUpdateFeedUrl("not a url", feed)).toBe(false);
  });
});
