import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { OnPremFirstRunStep } from "./OnPremFirstRunStep";
import { installOnPremDesktopBridge } from "./riparianTestFixtures";

describe("OnPremFirstRunStep", () => {
  it("checks and saves a typed server, refusing public HTTP", async () => {
    using bridge = installOnPremDesktopBridge(null);
    bridge.riparianAuthRequest.mockResolvedValue({ status: 200, body: "{}" });
    await using screen = await render(
      <OnPremFirstRunStep onSkip={() => {}}>
        <p>agent setup</p>
      </OnPremFirstRunStep>,
    );

    const input = screen.getByLabelText("Riparian server URL");
    await input.fill("http://riparian.example.com");
    await expect
      .element(
        screen.getByText("Use an HTTPS address, or HTTP on a private network, with no path."),
      )
      .toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Save and connect" })).toBeDisabled();

    await input.fill("https://riparian.corp.internal/");
    await screen.getByRole("button", { name: "Check server" }).click();
    await expect.element(screen.getByText("Server found.")).toBeInTheDocument();
    expect(bridge.riparianAuthRequest).toHaveBeenCalledWith({
      path: "/api/v1/auth/status",
      method: "GET",
      candidateServerUrl: "https://riparian.corp.internal",
    });

    await screen.getByRole("button", { name: "Use a separate relay URL" }).click();
    await screen.getByLabelText("Relay URL (optional)").fill("https://riparian.corp.internal:8091");
    await screen.getByRole("button", { name: "Save and connect" }).click();
    expect(bridge.setRiparianServerConfig).toHaveBeenCalledWith({
      serverUrl: "https://riparian.corp.internal",
      relayUrl: "https://riparian.corp.internal:8091",
    });
  });

  it("keeps a separate relay when the server is changed", async () => {
    using bridge = installOnPremDesktopBridge({
      serverUrl: "https://riparian.corp.internal:8090",
      relayUrl: "https://riparian.corp.internal:8091",
    });
    await using screen = await render(
      <OnPremFirstRunStep onSkip={() => {}}>
        <p>agent setup</p>
      </OnPremFirstRunStep>,
    );
    await screen.getByRole("button", { name: "Change server" }).click();
    await expect
      .element(screen.getByLabelText("Relay URL (optional)"))
      .toHaveValue("https://riparian.corp.internal:8091");
    await screen.getByRole("button", { name: "Save and connect" }).click();
    expect(bridge.setRiparianServerConfig).toHaveBeenCalledWith({
      serverUrl: "https://riparian.corp.internal:8090",
      relayUrl: "https://riparian.corp.internal:8091",
    });
  });

  it("lets a set-up server sign in, change, or skip", async () => {
    using _bridge = installOnPremDesktopBridge({
      serverUrl: "https://riparian.corp.internal",
      relayUrl: "https://riparian.corp.internal",
    });
    const onSkip = vi.fn();
    await using screen = await render(
      <OnPremFirstRunStep onSkip={onSkip}>
        <p>agent setup</p>
      </OnPremFirstRunStep>,
    );
    await expect.element(screen.getByText("https://riparian.corp.internal")).toBeInTheDocument();
    await screen.getByRole("button", { name: "Change server" }).click();
    await expect
      .element(screen.getByLabelText("Riparian server URL"))
      .toHaveValue("https://riparian.corp.internal");
    await screen.getByRole("button", { name: "Cancel" }).click();
    await screen.getByRole("button", { name: "Skip for now" }).click();
    expect(onSkip).toHaveBeenCalledOnce();
  });
});
