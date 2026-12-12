import { describe, expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { RiparianServerSettingsRow } from "./RiparianServerSettingsRow";
import { installOnPremDesktopBridge } from "./riparianTestFixtures";

describe("RiparianServerSettingsRow", () => {
  it("renders nothing outside RA Code On-Prem", async () => {
    await using screen = await render(<RiparianServerSettingsRow />);
    expect(screen.container.textContent).toBe("");
  });

  it("shows the server and clears it", async () => {
    using bridge = installOnPremDesktopBridge({
      serverUrl: "https://riparian.corp.internal",
      relayUrl: "https://riparian.corp.internal:8091",
    });
    await using screen = await render(<RiparianServerSettingsRow />);
    await expect
      .element(screen.getByText(/https:\/\/riparian\.corp\.internal, relay/))
      .toBeInTheDocument();

    await screen.getByRole("button", { name: "Clear" }).click();
    expect(bridge.setRiparianServerConfig).toHaveBeenCalledWith({
      serverUrl: null,
      relayUrl: null,
    });
  });

  it("re-enables the form when saving the same server", async () => {
    using bridge = installOnPremDesktopBridge({
      serverUrl: "https://riparian.corp.internal",
      relayUrl: "https://riparian.corp.internal",
    });
    await using screen = await render(<RiparianServerSettingsRow />);
    await screen.getByRole("button", { name: "Change" }).click();
    await screen.getByRole("button", { name: "Save and connect" }).click();
    expect(bridge.setRiparianServerConfig).toHaveBeenCalledOnce();
    await expect.element(screen.getByRole("button", { name: "Save and connect" })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("changes the server through the form", async () => {
    using bridge = installOnPremDesktopBridge(null);
    await using screen = await render(<RiparianServerSettingsRow />);
    await expect.element(screen.getByText(/Not set up/)).toBeInTheDocument();
    await screen.getByRole("button", { name: "Set up" }).click();
    await screen.getByLabelText("Riparian server URL").fill("http://10.0.0.5:8090/");
    await screen.getByRole("button", { name: "Save and connect" }).click();
    expect(bridge.setRiparianServerConfig).toHaveBeenCalledWith({
      serverUrl: "http://10.0.0.5:8090",
      relayUrl: null,
    });
  });
});
