import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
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
});
