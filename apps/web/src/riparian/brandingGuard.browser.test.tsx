import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { t3ConnectAccountPages } from "../components/clerk/T3ConnectAccountPages";
import { InstallT3Commands } from "../components/InstallT3Commands";
import { showBootError } from "../lib/bootError";
import { LabsSettingsPanel } from "../components/settings/LabsSettingsPanel";
import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import {
  STANDARD_THEME_CARDS,
  ThemePreviewCircles,
} from "../components/settings/ThemePreviewCircles";
import { UpdateEverythingDialog } from "../components/sidebar/UpdateEverythingDialog";

const UPSTREAM_BRAND = /\bT3[ -]Codes?\b|\bT3 (?:team|tool|home|server|desktop)\b/i;

/** Text and accessible names, which screen readers read as much as visible copy. */
function renderedCopy(root: ParentNode): string {
  const labels = [...root.querySelectorAll("[aria-label],[title],[alt]")].flatMap((element) =>
    ["aria-label", "title", "alt"].map((name) => element.getAttribute(name) ?? ""),
  );
  return [root.textContent ?? "", ...labels].join("\n");
}

describe("RA Code branding in the rendered UI", () => {
  it("keeps Connect and mobile clients available without offering a Chat subscription", () => {
    const pages = t3ConnectAccountPages().map((page) => page.url);
    expect(pages).toContain("t3-connect");
    expect(pages).toContain("mobile-clients");
    expect(pages).not.toContain("t3-chat");
    expect(STANDARD_THEME_CARDS.map((card) => card.label)).not.toContain("T3 Chat");
  });

  it.each(["en", "de", "ja"])("uses racode for setup and PATH guidance in %s", async (locale) => {
    await using screen = await render(<InstallT3Commands command="t3 connect" />, { locale });
    const copy = renderedCopy(screen.container);
    expect(copy).toContain("/releases/racode/install.sh");
    expect(copy).toContain("/releases/racode/install.ps1");
    expect(copy).toContain("racode connect");
    expect(copy).not.toMatch(/\bt3\b/u);
  });

  it.each(["en", "sv", "de", "ja"])("names Riparian in Labs settings in %s", async (locale) => {
    await using screen = await render(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <LabsSettingsPanel />
      </SettingsScopeProvider>,
      { locale },
    );
    const copy = renderedCopy(screen.container);
    expect(copy).toMatch(/Riparian|RA Code/);
    expect(copy).not.toMatch(UPSTREAM_BRAND);
  });

  it("names RA Code in the update dialog and theme previews", async () => {
    const card = STANDARD_THEME_CARDS.find((candidate) => candidate.label === "RA Code");
    expect(card).toBeDefined();
    await using screen = await render(
      <>
        <UpdateEverythingDialog
          open
          onOpenChange={() => {}}
          version="1.2.3"
          providerCount={0}
          rows={[
            {
              environmentId: null,
              label: "This Mac",
              app: "this-app",
              skipped: null,
              providers: [],
            },
          ]}
          restarts={[]}
          onConfirm={() => {}}
        />
        <ThemePreviewCircles
          label={card!.label}
          activeModes={[]}
          onSelectMode={() => {}}
          previews={card!.previews}
        />
      </>,
    );
    const copy = `${renderedCopy(screen.container)}\n${renderedCopy(document.body)}`;
    expect(copy).toContain("RA Code");
    expect(copy).not.toMatch(UPSTREAM_BRAND);
  });

  it("names RA Code and links to Riparian on the boot error page", () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const bootShell = document.createElement("div");
    bootShell.id = "boot-shell";
    document.body.append(bootShell);
    using _bootShell = { [Symbol.dispose]: () => bootShell.remove() };

    showBootError(new Error("boom"));

    const copy = renderedCopy(bootShell);
    expect(copy).toContain("RA Code failed to start");
    expect(copy).not.toMatch(UPSTREAM_BRAND);
    const links = [...bootShell.querySelectorAll("a")].map((link) => link.href);
    expect(links).toContain("https://riparian.ai/#contact");
    expect(links.join("\n")).not.toMatch(/t3\.codes|pingdotgg/);
  });
});
