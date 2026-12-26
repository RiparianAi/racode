import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthAdministrativeClientScopes,
  AuthRelayConfigureScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  RelayEnvironmentLinkLimitExceededError,
  type RelayManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const testState = vi.hoisted(() => ({
  scopes: new Set<string>(),
  signedIn: true,
  discoveryAtom: {},
  snapshot: null as EnvironmentCloudLinkStateResult | null,
  renderedSnapshot: null as EnvironmentCloudLinkStateResult | null,
  /** Render from the real link state hook, with only the environment's answer faked. */
  readsLinkState: false,
  relayProviderKind: null as RelayManagedEndpointProviderKind | null,
  getToken: vi.fn<() => Promise<string | null>>(),
  link: vi.fn(),
  unlink: vi.fn(),
  preferences: vi.fn(),
  refreshDiscovery: vi.fn(),
  refreshLink: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: never) =>
      atom === testState.discoveryAtom
        ? {
            environments: new Map(
              testState.relayProviderKind === null
                ? []
                : [
                    [
                      "service",
                      { environment: { endpoint: { providerKind: testState.relayProviderKind } } },
                    ],
                  ],
            ),
          }
        : actual.useAtomValue(atom)) as never,
  };
});
vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useClerk: (() => ({})) as never,
  useAuth: (() => ({
    getToken: testState.getToken,
    isSignedIn: testState.signedIn,
    userId: testState.signedIn ? "account-1" : null,
  })) as never,
}));
vi.mock(import("../components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: testState.toast } as never };
});
vi.mock(import("../state/relay"), async (original) => {
  const [actual, Atom] = await Promise.all([original(), import("effect/reactivity/Atom")]);
  const discoveryAtom = Atom.make(() => ({
    environments: new Map(
      testState.relayProviderKind === null
        ? []
        : [
            [
              "service",
              { environment: { endpoint: { providerKind: testState.relayProviderKind } } },
            ],
          ],
    ),
  }));
  testState.discoveryAtom = discoveryAtom;
  return {
    ...actual,
    relayEnvironmentDiscovery: {
      ...actual.relayEnvironmentDiscovery,
      refresh: testState.refreshDiscovery,
      stateValueAtom: discoveryAtom,
    } as never,
  };
});
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (_environmentId, scope) => testState.scopes.has(scope),
  useEnvironmentScope: (_environmentId, scope) => testState.scopes.has(scope),
  readEnvironmentCanConfigureRelay: () => testState.scopes.has(AuthRelayConfigureScope),
}));
vi.mock(import("../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("./linkEnvironmentAtoms"), async (original) => ({
  ...(await original()),
  linkEnvironment: testState.link as never,
  unlinkEnvironment: testState.unlink as never,
  updateEnvironmentPreferences: testState.preferences as never,
}));
vi.mock(import("@t3tools/client-runtime/cloud-link"), async (original) => {
  const [actual, Atom] = await Promise.all([original(), import("effect/reactivity/Atom")]);
  return {
    ...actual,
    createCloudLinkStateAtom: ((runtime: Parameters<typeof actual.createCloudLinkStateAtom>[0]) =>
      Atom.family(() => runtime.atom(Effect.sync(() => testState.snapshot)))) as never,
    readCloudLinkState: (() => Effect.sync(() => testState.snapshot)) as never,
  };
});
vi.mock(import("./cloudLinkState"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readCachedCloudLinkState: () => testState.snapshot,
    useCloudLinkState: ((environmentId: EnvironmentId | null) =>
      testState.readsLinkState
        ? actual.useCloudLinkState(environmentId)
        : {
            target: environmentId === null ? null : { environmentId },
            data: testState.renderedSnapshot,
            error: null,
            isPending: false,
            refresh: testState.refreshLink,
          }) as never,
  };
});
vi.mock(import("./publicConfig"), async (original) => ({
  ...(await original()),
  resolveRelayClerkTokenOptions: () => ({}) as never,
}));

import {
  CloudEnvironmentLinkError,
  type CloudLinkDesiredState,
} from "@t3tools/client-runtime/cloud-link";
import { CloudLinkRow } from "../components/settings/SavedEnvironmentRows";
import { RIPARIAN_CONFIG_STORAGE_KEY } from "../riparian/riparianConfig";
import { installOnPremDesktopBridge } from "../riparian/riparianTestFixtures";
import { useCloudLinkController } from "./useCloudLinkController";

const target = { environmentId: EnvironmentId.make("service") };
const linkedState: EnvironmentCloudLinkStateResult = {
  linked: true,
  cloudUserId: "account-1",
  relayUrl: "https://relay.example.com",
  relayIssuer: "https://relay.example.com",
  managedTunnelActive: true,
  publishAgentActivity: false,
};

type Controller = ReturnType<typeof useCloudLinkController>;

function ControllerProbe({ onRender }: { onRender: (controller: Controller) => void }) {
  const value = useCloudLinkController(target.environmentId);
  useLayoutEffect(() => {
    onRender(value);
  });
  return null;
}

async function mountController() {
  let controller: Controller | null = null;
  const screen = await render(
    <ControllerProbe
      onRender={(value) => {
        controller = value;
      }}
    />,
  );
  return Object.assign(screen, {
    // Object.assign would copy a getter's value once, so read the latest render through a function.
    controller: () => controller,
    async reconcile(desired: CloudLinkDesiredState) {
      let succeeded = false;
      await act(async () => {
        if (controller === null) throw new Error("Controller is not mounted.");
        succeeded = await controller.reconcileCloudState(desired);
      });
      return succeeded;
    },
  });
}

function expectNoMutations() {
  expect(testState.link).not.toHaveBeenCalled();
  expect(testState.unlink).not.toHaveBeenCalled();
  expect(testState.preferences).not.toHaveBeenCalled();
}

function setup() {
  testState.scopes = new Set(AuthAdministrativeClientScopes);
  testState.signedIn = true;
  testState.snapshot = linkedState;
  testState.renderedSnapshot = linkedState;
  testState.readsLinkState = false;
  testState.relayProviderKind = null;
  testState.getToken.mockReset().mockResolvedValue("clerk-token");
  for (const command of [
    testState.link,
    testState.unlink,
    testState.preferences,
    testState.refreshDiscovery,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success({}));
  }
  testState.refreshLink.mockReset();
  testState.toast.mockReset();
  return vi.spyOn(console, "error").mockImplementation(() => undefined);
}

describe("useCloudLinkController", () => {
  it.each([AuthRelayReadScope, AuthRelayWriteScope])(
    "does not mutate without %s, even with a cached link snapshot",
    async (scope) => {
      using _setup = setup();
      await using screen = await mountController();
      testState.scopes.delete(scope);

      expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(false);
      expect(testState.getToken).not.toHaveBeenCalled();
      expectNoMutations();
    },
  );

  it("does not interpret unavailable link state as an unlinked environment", async () => {
    using _setup = setup();
    testState.snapshot = null;
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: false, publish: true })).toBe(false);
    expect(testState.getToken).not.toHaveBeenCalled();
    expectNoMutations();
  });

  it("still lets an authorized user unlink when the cloud token is unavailable", async () => {
    using _setup = setup();
    await using screen = await mountController();
    testState.getToken.mockRejectedValueOnce(new Error("Cloud sign-in unavailable"));

    expect(await screen.reconcile({ managedTunnel: false, publish: false })).toBe(true);
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target, clerkToken: null });
    expect(testState.link).not.toHaveBeenCalled();
    expect(testState.preferences).not.toHaveBeenCalled();
  });

  it("reports a relay tunnel cap refusal as tunnelLimit instead of an error", async () => {
    using _setup = setup();
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.link.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new CloudEnvironmentLinkError({
            message: "environment-links failed",
            cause: new ManagedRelay.ManagedRelayRequestFailedError({
              action: "link relay environment",
              cause: null,
              relayError: new RelayEnvironmentLinkLimitExceededError({
                code: "environment_link_limit_exceeded",
                maxTunnels: 3,
                traceId: "trace-1",
              }),
            }),
          }),
        ),
      ),
    );
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: true, publish: false })).toBe(false);
    expect(screen.controller()?.tunnelLimit).toBe(3);
    expect(screen.controller()?.operationError).toBeNull();
    expect(testState.toast).not.toHaveBeenCalled();
  });

  describe("On-Prem", () => {
    const directLink = { ...linkedState, managedTunnelActive: false };
    function setupOnPrem(state: EnvironmentCloudLinkStateResult) {
      const consoleError = setup();
      testState.snapshot = state;
      testState.renderedSnapshot = state;
      testState.relayProviderKind = "manual";
      window.localStorage.setItem(
        RIPARIAN_CONFIG_STORAGE_KEY,
        JSON.stringify({ authMode: "riparian", relayUrl: "https://relay.example.com" }),
      );
      return {
        [Symbol.dispose]: () => {
          window.localStorage.removeItem(RIPARIAN_CONFIG_STORAGE_KEY);
          consoleError.mockRestore();
        },
      };
    }

    it("saves the activity preference without a relay token, a relink or the relay's list", async () => {
      using _setup = setupOnPrem(directLink);
      testState.getToken.mockRejectedValue(new Error("Relay token unavailable"));
      testState.refreshDiscovery.mockResolvedValue(
        AsyncResult.failure(Cause.fail(new Error("Relay unavailable"))),
      );
      await using screen = await mountController();

      expect(screen.controller()?.connectActive).toBe(true);
      expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(true);
      expect(testState.preferences).toHaveBeenCalledExactlyOnceWith({
        target,
        publishAgentActivity: true,
      });
      expect(testState.link).not.toHaveBeenCalled();
      expect(testState.unlink).not.toHaveBeenCalled();
      expect(testState.toast).not.toHaveBeenCalled();
    });

    it.each([
      { holder: "account", held: { cloudUserId: "account-2" } },
      { holder: "relay", held: { relayUrl: "https://relay-a.example.com" } },
    ])("replaces another $holder's registration without removing it first", async ({ held }) => {
      using _setup = setupOnPrem({ ...directLink, publishAgentActivity: true, ...held });
      await using screen = await mountController();

      expect(screen.controller()?.connectActive).toBe(false);
      expect(screen.controller()?.registeredElsewhere).toBe(true);
      expect(screen.controller()?.publishAgentActivity).toBe(false);

      testState.link.mockResolvedValueOnce(
        AsyncResult.failure(Cause.fail(new Error("Relay down"))),
      );
      expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(false);
      expect(testState.unlink).not.toHaveBeenCalled();
      expect(testState.preferences).not.toHaveBeenCalled();
      testState.link.mockClear();

      // What onboarding submits with both switches on.
      expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(true);
      expect(testState.unlink).not.toHaveBeenCalled();
      expect(testState.link).toHaveBeenCalledExactlyOnceWith({
        target,
        clerkToken: "clerk-token",
        mode: "managed",
        replaceExisting: true,
        publishAgentActivity: true,
      });
      // The replacement already saved the preference.
      expect(testState.preferences).not.toHaveBeenCalled();
      testState.link.mockClear();

      expect(
        await screen.reconcile({
          managedTunnel: true,
          publish: true,
          holdWebhooksWhileOffline: false,
        }),
      ).toBe(true);
      expect(testState.link).toHaveBeenCalledBefore(testState.preferences);
    });

    it.each([
      { name: "signed out", signedIn: false },
      { name: "signed in without relay:configure", signedIn: true },
    ])("shows and disconnects another account's registration in Settings, $name", async (input) => {
      using _setup = setupOnPrem({
        ...directLink,
        cloudUserId: "account-2",
        linkableHere: false,
      });
      testState.signedIn = input.signedIn;
      testState.scopes = new Set([AuthRelayReadScope, AuthRelayWriteScope]);
      await using screen = await render(
        <CloudLinkRow
          environmentId={target.environmentId}
          canReadRelay
          canManageRelay
          connectDeviceApproval={null}
        />,
      );

      await expect.element(screen.getByText("Current registration")).toBeVisible();
      await screen.getByRole("button", { name: "Disconnect" }).click();
      // The other account's relay entry is not this account's to delete.
      await vi.waitFor(() =>
        expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target, clerkToken: null }),
      );
      await vi.waitFor(() => expect(testState.refreshLink).toHaveBeenCalled());
      expect(testState.getToken).not.toHaveBeenCalled();
      expect(testState.link).not.toHaveBeenCalled();
    });

    it("still disconnects a registration after this app's server is cleared", async () => {
      using _setup = setup();
      using _bridge = installOnPremDesktopBridge({ serverUrl: null, relayUrl: null });
      testState.signedIn = false;
      testState.snapshot = directLink;
      testState.readsLinkState = true;
      // Settings needs both: `relay:read` to see the registration, `relay:write` to remove it.
      testState.scopes = new Set([AuthRelayReadScope, AuthRelayWriteScope]);
      const row = (scopes: {
        readonly canReadRelay: boolean;
        readonly canManageRelay: boolean;
      }) => (
        <CloudLinkRow
          environmentId={target.environmentId}
          connectDeviceApproval={null}
          {...scopes}
        />
      );
      await using screen = await render(row({ canReadRelay: true, canManageRelay: true }));

      await expect.element(screen.getByText("Current registration")).toBeVisible();
      expect(screen.getByRole("switch").elements()).toHaveLength(0);
      await screen.getByRole("button", { name: "Disconnect" }).click();
      await vi.waitFor(() =>
        expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target, clerkToken: null }),
      );

      await screen.rerender(row({ canReadRelay: true, canManageRelay: false }));
      await expect.element(screen.getByText("Current registration")).not.toBeInTheDocument();
    });

    it("does not register or unlink to publish activity alone", async () => {
      using _setup = setupOnPrem({ ...directLink, linked: false });
      await using screen = await mountController();

      expect(await screen.reconcile({ managedTunnel: false, publish: true })).toBe(false);
      expectNoMutations();
    });
  });
});
