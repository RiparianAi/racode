// oxlint-disable t3code/no-mock-soup-in-tests -- pre-existing Riparian On-Prem test stubbing env, settings and public config
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { RiparianAuthProvider } from "../../riparian/riparianAuthCore";
import { installOnPremDesktopBridge } from "../../riparian/riparianTestFixtures";
import { DesktopSignInStep } from "./DesktopSignInStep";

vi.mock(import("../../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettingsHydrationStatus: () => "ready",
  useClientSettings: ((select: (settings: { onboardingCompletedAt: null }) => unknown) =>
    select({ onboardingCompletedAt: null })) as never,
}));
vi.mock(import("../../state/managedPolicy"), async (original) => ({
  ...(await original()),
  usePrimaryManagedPolicy: () => undefined,
}));
// A fresh On-Prem profile has no Connect config at all.
vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => false,
}));

describe("DesktopSignInStep on RA Code On-Prem", () => {
  it("asks a fresh install for its server instead of skipping setup", async () => {
    using bridge = installOnPremDesktopBridge(null);
    using fetchSpy = vi.spyOn(window, "fetch");
    await using screen = await render(
      <RiparianAuthProvider>
        <DesktopSignInStep enabled>
          <p>agent setup</p>
        </DesktopSignInStep>
      </RiparianAuthProvider>,
    );

    await expect
      .element(screen.getByRole("heading", { name: "Welcome to RA Code On-Prem" }))
      .toBeInTheDocument();
    await expect.element(screen.getByLabelText("Riparian server URL")).toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("agent setup");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bridge.riparianAuthRequest).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Skip for now" }).click();
    await expect.element(screen.getByText("agent setup")).toBeInTheDocument();
  });
});
