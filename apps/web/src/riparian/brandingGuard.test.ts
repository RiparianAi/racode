import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { rebrandTranslationCatalog } from "@t3tools/shared/riparianBrand";
import { describe, expect, it } from "vite-plus/test";

import { MOBILE_APP_URL } from "../branding";
import { nextTurnDetailAnnouncement } from "../components/chat/turnDetailAnnouncement";
import { clientPresentationMetadata } from "../connection/clientMetadata";
import { handleDesktopAppActivationRequest } from "../desktopAppActivation";
import { PRIVACY_POLICY_URL } from "../legalLinks";
import {
  resolveRiparianDesktopDownloadUrl,
  resolveRiparianInstallCommands,
} from "./riparianConfig";

const UPSTREAM_BRAND = /\bT3[ -]Codes?\b|t3\.codes|pingdotgg\/t3code/i;
const PRODUCT_PHRASE = /\bT3 (?:team|tool|home|server|desktop)\b/i;
const LEFTOVER_T3 = /\bT3\b(?![ -]Chat)/;

const catalogs = import.meta.glob<Record<string, unknown>>("../i18n/translations/*.json", {
  eager: true,
  import: "default",
});

const textOf = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(textOf)
      : value !== null && typeof value === "object"
        ? Object.values(value).flatMap(textOf)
        : [];

describe("RA Code branding", () => {
  it("names RA Code in client labels, announcements and activation errors", async () => {
    const identity = { userAgent: "Mozilla/5.0", platform: "MacIntel", maxTouchPoints: 0 };
    expect(
      clientPresentationMetadata({
        appVersion: "0.0.0",
        hosted: false,
        identity,
        desktopBridge: { getClientPlatform: () => "darwin" },
      }).label,
    ).toBe("RA Code Desktop");
    expect(
      clientPresentationMetadata({
        appVersion: "0.0.0",
        hosted: true,
        identity,
        desktopBridge: undefined,
      }).label,
    ).toBe("RA Code Web");

    const message = { id: "m1", text: "Done", finished: true, fresh: true };
    const baseline = nextTurnDetailAnnouncement(null, {
      level: "messages",
      status: "working",
      activity: null,
      messages: [],
      tailId: null,
    });
    expect(
      nextTurnDetailAnnouncement(baseline.memory, {
        level: "messages",
        status: "working",
        activity: null,
        messages: [message],
        tailId: null,
      }).messages,
    ).toEqual(["RA Code: Done"]);

    const environmentId = EnvironmentId.make("primary");
    const response = await handleDesktopAppActivationRequest(
      {
        version: 1,
        requestId: "request-1",
        type: "open-workspace",
        workspaceRoot: "/workspace/project",
        platform: "linux",
      },
      {
        getTarget: () => ({ environmentId, platform: "linux" }),
        findProject: () => null,
        createProject: () => Promise.reject("offline"),
        waitForProject: () => Promise.resolve(),
        openThread: () => Promise.resolve(null),
      },
    );
    expect(response).toMatchObject({ ok: false, message: "RA Code could not add the project." });
  });

  it("links to Riparian instead of upstream T3 Code destinations", () => {
    const install = resolveRiparianInstallCommands("t3 serve");
    if (!install) throw new Error("Cloud setup commands are missing");
    for (const url of [
      PRIVACY_POLICY_URL,
      MOBILE_APP_URL,
      resolveRiparianDesktopDownloadUrl(),
      install.unixInstall,
      install.windowsInstall,
    ]) {
      expect(url).not.toMatch(UPSTREAM_BRAND);
      expect(url).toMatch(/riparian/i);
    }
  });

  const english = catalogs["../i18n/translations/en.json"]!;
  const productPhraseKeys = Object.keys(english).filter((key) =>
    textOf(english[key]).some((text) => PRODUCT_PHRASE.test(text)),
  );

  it("finds the Labs, Feedback and home phrases to check", () => {
    expect(productPhraseKeys.length).toBeGreaterThan(5);
  });

  it.each(Object.entries(catalogs))(
    "rebrands every customer-facing T3 name in %s",
    (_, catalog) => {
      const rebranded = rebrandTranslationCatalog(catalog);
      expect(textOf(rebranded).filter((text) => UPSTREAM_BRAND.test(text))).toEqual([]);
      expect(
        productPhraseKeys.flatMap((key) =>
          textOf(rebranded[key]).filter((text) => LEFTOVER_T3.test(text)),
        ),
      ).toEqual([]);
    },
  );
});
