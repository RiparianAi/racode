import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
  mapManagedRelayError,
  presentConnectionState,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { Discovery, ManagedRelay } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { RegistryProvider } from "@effect/atom-react";
import * as Option from "effect/Option";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { relayEnvironmentDiscovery } from "~/state/relay";
import { CloudEnvironmentConnectRows } from "./CloudEnvironmentConnectList";

const RELAY_URL = "https://relay.example.test";
const environmentId = EnvironmentId.make("mac-mini");

const discovery: Discovery.RelayEnvironmentDiscoveryState = {
  ...Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
  environments: new Map([
    [
      environmentId,
      {
        environment: {
          environmentId,
          label: "Mac mini",
          endpoint: {
            httpBaseUrl: "https://mac-mini.example.test",
            wsBaseUrl: "wss://mac-mini.example.test",
            providerKind: "cloudflare_tunnel",
          },
          linkedAt: "2026-12-01T00:00:00.000Z",
        },
        availability: "online",
        status: Option.none(),
        error: Option.none(),
      },
    ],
  ]),
};

/** Each config read is a synchronous IPC call in the On-Prem desktop app. */
function stubDesktop(edition: "cloud" | "onprem") {
  const getRiparianServerConfig = vi.fn(() => ({
    serverUrl: "https://riparian.example.test",
    relayUrl: RELAY_URL,
  }));
  vi.stubGlobal("window", {
    desktopBridge: {
      riparianEdition: edition,
      getRiparianServerConfig,
    } as unknown as DesktopBridge,
  });
  return getRiparianServerConfig;
}

function renderSavedRow(phase: "backoff" | "blocked", lastFailure: ConnectionAttemptError) {
  const row = (selection: boolean) =>
    renderToStaticMarkup(
      <RegistryProvider initialValues={[[relayEnvironmentDiscovery.stateValueAtom, discovery]]}>
        <CloudEnvironmentConnectRows
          primaryEnvironmentId={null}
          showSavedEnvironments
          savedEnvironments={[
            {
              environmentId,
              entry: { target: new RelayConnectionTarget({ environmentId, label: "Mac mini" }) },
              connection: presentConnectionState({
                ...AVAILABLE_CONNECTION_STATE,
                phase,
                lastFailure,
              }),
              relayManaged: true,
            },
          ]}
          {...(selection ? { selection: { selectedIds: new Set(), onChange: () => {} } } : {})}
        />
      </RegistryProvider>,
    );
  const markup = row(false);
  return {
    dotLabel: /aria-label="([^"]*)"/.exec(markup)?.[1],
    statusText: /<p class="mt-1[^>]*>([^<]*)</.exec(markup)?.[1],
    selectionRow: () => row(true),
  };
}

describe("saved T3 Connect rows", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const unreachable = mapManagedRelayError(
    new ManagedRelay.ManagedRelayRequestFailedError({
      action: "list relay-managed environments",
      transportFailed: true,
      cause: null,
    }),
  );

  it.each(["backoff", "blocked"] as const)(
    "gives On-Prem relay advice in the text and status dot while %s",
    (phase) => {
      const readConfig = stubDesktop("onprem");
      const row = renderSavedRow(phase, unreachable);

      expect(readConfig).toHaveBeenCalledTimes(1);
      expect(row.statusText).toContain(RELAY_URL);
      expect(row.dotLabel).toBe(row.statusText);
      const selectionRow = row.selectionRow();
      expect(selectionRow).toContain(RELAY_URL);
      expect(selectionRow).not.toContain("DNS or firewall");
    },
  );

  it("keeps the failure's own detail when it is not the On-Prem relay's", () => {
    const readConfig = stubDesktop("onprem");
    const unsupported = renderSavedRow(
      "blocked",
      new ConnectionBlockedError({ reason: "unsupported", detail: "Update this app." }),
    );
    expect(unsupported.statusText).toBe("Client not supported");
    expect(unsupported.dotLabel).toBe("Update this app.");
    const closed = renderSavedRow(
      "backoff",
      new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
    );
    expect(closed.dotLabel).toBe("Socket closed.");
    expect(readConfig).not.toHaveBeenCalled();

    stubDesktop("cloud");
    const cloud = renderSavedRow("backoff", unreachable);
    expect(cloud.statusText).toContain("DNS or firewall");
    expect(cloud.dotLabel).toMatch(/^Could not list relay-managed environments\..*DNS or firewall/);
  });
});
