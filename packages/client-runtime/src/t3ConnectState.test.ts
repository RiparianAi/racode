import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { describe, expect, it } from "vite-plus/test";

import { cloudChangeReplacesLink } from "./t3ConnectState.ts";

function linkState(input: {
  readonly linked: boolean;
  readonly tunnel: boolean;
  readonly revoked?: boolean;
}): EnvironmentCloudLinkStateResult {
  return {
    linked: input.linked,
    cloudUserId: input.linked ? "user" : null,
    relayUrl: input.linked ? "https://relay.example.test" : null,
    relayIssuer: null,
    managedTunnelActive: input.tunnel,
    publishAgentActivity: input.linked,
    linkRevoked: input.revoked ?? false,
  };
}

const owner = { userId: "user", relayUrl: "https://relay.example.test/" };

describe("cloudChangeReplacesLink", () => {
  it.each([
    {
      name: "linking a tunnel",
      state: { linked: false, tunnel: false },
      tunnel: true,
      publish: false,
      expected: true,
    },
    {
      name: "repairing a revoked link",
      state: { linked: true, tunnel: true, revoked: true },
      tunnel: true,
      publish: true,
      expected: true,
    },
    {
      name: "dropping the tunnel but keeping publish",
      state: { linked: true, tunnel: true },
      tunnel: false,
      publish: true,
      expected: true,
    },
    {
      name: "unlinking",
      state: { linked: true, tunnel: true },
      tunnel: false,
      publish: false,
      expected: false,
    },
    {
      name: "toggling publish on a tunnel link",
      state: { linked: true, tunnel: true },
      tunnel: true,
      publish: false,
      expected: false,
    },
    {
      name: "On-Prem: registering",
      onPrem: owner,
      state: { linked: false, tunnel: false },
      tunnel: true,
      publish: false,
      expected: true,
    },
    {
      name: "On-Prem: toggling publish on a direct link",
      onPrem: owner,
      state: { linked: true, tunnel: false },
      tunnel: true,
      publish: false,
      expected: false,
    },
    {
      name: "On-Prem: registering again after a revoked link",
      onPrem: owner,
      state: { linked: true, tunnel: false, revoked: true },
      tunnel: true,
      publish: true,
      expected: true,
    },
    {
      name: "On-Prem: publishing on another account's registration",
      onPrem: { ...owner, userId: "other-user" },
      state: { linked: true, tunnel: false },
      tunnel: true,
      publish: true,
      expected: true,
    },
    {
      name: "On-Prem: publishing on another relay's registration",
      onPrem: { ...owner, relayUrl: "https://other-relay.example.test" },
      state: { linked: true, tunnel: false },
      tunnel: true,
      publish: true,
      expected: true,
    },
  ])("$name → $expected", ({ onPrem, state, tunnel, publish, expected }) => {
    expect(
      cloudChangeReplacesLink(
        linkState(state),
        undefined,
        { managedTunnel: tunnel, publish },
        onPrem,
      ),
    ).toBe(expected);
  });
});
