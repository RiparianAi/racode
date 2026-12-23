import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { I18nProvider } from "../i18n/I18nProvider";
import { OnPremFirstRunStep } from "./OnPremFirstRunStep";
import {
  RiparianAuthProvider,
  riparianSessionStorageKey,
  useRiparianAuthContext,
} from "./riparianAuthCore";
import { installOnPremDesktopBridge } from "./riparianTestFixtures";

function AuthProbe() {
  const auth = useRiparianAuthContext();
  return (
    <div>
      <span data-testid="state">
        {auth?.isLoaded ? (auth.isSignedIn ? `signed in ${auth.userId}` : "signed out") : "loading"}
      </span>
      <button type="button" onClick={() => auth?.openSignIn()}>
        open sign in
      </button>
      <button type="button" onClick={() => auth?.openUserProfile()}>
        open profile
      </button>
    </div>
  );
}

describe("RiparianAuthProvider", () => {
  it("scopes session tokens to the server origin", () => {
    expect(riparianSessionStorageKey("https://a.example.com/")).toBe(
      "riparian:session_token:https://a.example.com",
    );
    expect(riparianSessionStorageKey("https://b.example.com:8090")).toBe(
      "riparian:session_token:https://b.example.com:8090",
    );
  });

  it("makes no request on an unconfigured On-Prem desktop and asks for the server", async () => {
    using bridge = installOnPremDesktopBridge(null);
    using fetchSpy = vi.spyOn(window, "fetch");
    window.localStorage.setItem("riparian:session_token", "legacy-token");

    await using screen = await render(
      <RiparianAuthProvider>
        <AuthProbe />
      </RiparianAuthProvider>,
    );

    await expect.element(screen.getByTestId("state")).toHaveTextContent("signed out");
    expect(bridge.riparianAuthRequest).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("riparian:session_token")).toBeNull();

    await screen.getByRole("button", { name: "open sign in" }).click();
    await expect
      .element(page.getByRole("heading", { name: "Set up your Riparian server" }))
      .toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("signs in through the desktop host with this server's token only", async () => {
    using bridge = installOnPremDesktopBridge({
      serverUrl: "https://riparian.corp.internal",
      relayUrl: "https://riparian.corp.internal",
    });
    using fetchSpy = vi.spyOn(window, "fetch");
    window.localStorage.setItem(
      "riparian:session_token:https://riparian.corp.internal",
      "session-a",
    );
    window.localStorage.setItem("riparian:session_token:https://other.example.com", "session-b");
    bridge.riparianAuthRequest.mockImplementation(async () => ({
      status: 200,
      body: JSON.stringify({ authenticated: true, user: { id: "user-1", email: "a@example.com" } }),
    }));

    await using screen = await render(
      <RiparianAuthProvider>
        <AuthProbe />
      </RiparianAuthProvider>,
    );

    await expect.element(screen.getByTestId("state")).toHaveTextContent("signed in user-1");
    expect(bridge.riparianAuthRequest).toHaveBeenCalledWith({
      path: "/api/v1/auth/status",
      method: "GET",
      serverUrl: "https://riparian.corp.internal",
      sessionToken: "session-a",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  const server = {
    serverUrl: "https://riparian.corp.internal",
    relayUrl: "https://riparian.corp.internal",
  };
  it.each([
    {
      dialog: "Sign in",
      config: server,
      reply: { status: 401, body: "{}" },
      opener: "Sign in",
      dismiss: "Cancel",
      ui: (
        <OnPremFirstRunStep onSkip={() => {}}>
          <p>agent setup</p>
        </OnPremFirstRunStep>
      ),
    },
    {
      dialog: "Set up your Riparian server",
      config: null,
      reply: { status: 401, body: "{}" },
      opener: "open sign in",
      dismiss: "Cancel",
      ui: <AuthProbe />,
    },
    {
      dialog: "Account settings",
      config: server,
      reply: {
        status: 200,
        body: JSON.stringify({
          authenticated: true,
          user: { id: "user-1", email: "a@example.com" },
        }),
      },
      opener: "open profile",
      dismiss: "Close",
      ui: <AuthProbe />,
    },
  ])("reopens the $dialog dialog after dismissing it", async (scenario) => {
    using bridge = installOnPremDesktopBridge(scenario.config);
    bridge.riparianAuthRequest.mockResolvedValue(scenario.reply);
    // The app's own provider, placed as in main.tsx, so nothing hides a dialog outside it.
    await using screen = await render(
      <I18nProvider>
        <RiparianAuthProvider>{scenario.ui}</RiparianAuthProvider>
      </I18nProvider>,
      { locale: false },
    );
    if (scenario.reply.status === 200) {
      await expect.element(screen.getByTestId("state")).toHaveTextContent("signed in user-1");
    }
    const opener = screen.getByRole("button", { name: scenario.opener, exact: true });
    const dialog = page.getByRole("dialog", { name: scenario.dialog, exact: true });

    await opener.click();
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("button", { name: scenario.dismiss, exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();

    await opener.click();
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });
});
