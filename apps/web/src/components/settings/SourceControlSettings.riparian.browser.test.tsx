// oxlint-disable t3code/no-mock-soup-in-tests -- RIP-260 provider UI tests stub the query and scope modules; migrate to e2e scenarios later.
import "~/index.css";

import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import * as atomCommands from "../../state/use-atom-command";

type Auth = {
  readonly status: "authenticated" | "unauthenticated" | "unknown";
  readonly account?: string;
  readonly detail?: string;
};

const state = vi.hoisted(() => ({
  riparian: null as null | { readonly status: "available" | "missing"; readonly auth: Auth },
  offered: undefined as Record<string, boolean> | undefined,
  canUpdateSettings: undefined as unknown,
}));

const ON_PREM_INSTALL =
  "Install the RiparianAi CLI (`ra`) from https://git.corp.example/releases/cli/, then sign in with `ra auth login --host https://git.corp.example --with-token`.";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === state.canUpdateSettings
        ? true
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(
            atom,
            ...rest,
          )) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: vi.fn(() => vi.fn()) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => {
    const riparian = state.riparian;
    return {
      data: {
        versionControlSystems: [],
        sourceControlProviders:
          riparian === null
            ? []
            : [
                {
                  kind: "riparian",
                  label: "RiparianAi",
                  executable: "ra",
                  status: riparian.status,
                  version: Option.none(),
                  installHint: ON_PREM_INSTALL,
                  detail: Option.none(),
                  auth: {
                    status: riparian.auth.status,
                    account: Option.fromNullishOr(riparian.auth.account),
                    host: Option.some("git.corp.example"),
                    detail: Option.fromNullishOr(riparian.auth.detail),
                  },
                },
              ],
      },
      isPending: false,
      error: null,
      refresh: () => undefined,
    };
  }) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const environment = {
      environmentId: "env",
      label: "Build workstation",
      connection: { phase: "connected" },
      serverConfig: { settings: { offeredSourceControlProviders: state.offered } },
    };
    return {
      scope: { kind: "environment", environmentIds: ["env"] },
      environment,
      environments: [environment],
      connectedEnvironments: [environment],
      targets: [],
      target: null,
    };
  }) as never,
}));
import { serverEnvironment } from "../../state/server";
import { SourceControlSettingsPanel } from "./SourceControlSettings";

state.canUpdateSettings = serverEnvironment.updateSettings.permissionAtom("env" as never);

const show = (riparian: NonNullable<typeof state.riparian>, offered?: Record<string, boolean>) => {
  state.riparian = riparian;
  state.offered = offered;
  return render(<SourceControlSettingsPanel />);
};

it("tells an On-Prem user to install ra from their own server", async () => {
  await using screen = await show({ status: "missing", auth: { status: "unknown" } });
  await expect.element(screen.getByText(/git\.corp\.example\/releases\/cli/u)).toBeVisible();
  await expect.element(screen.getByText(/riparian\.ai/u)).not.toBeInTheDocument();
});

it.each([
  [
    "signed out",
    "`ra` is not signed in. Create an API token with `actions:read,repo:write` scopes",
  ],
  [
    "missing repo:read",
    "cannot read repositories. Sign in with an API token that has the `repo:read` scope.",
  ],
  [
    "session token",
    "`ra` is signed in with a session token, which Riparian's git server does not accept.",
  ],
])("shows ra's own sign-in guidance when %s", async (_case, detail) => {
  await using screen = await show({
    status: "available",
    auth: { status: "unauthenticated", detail: `${detail} More.` },
  });
  await expect.element(screen.getByText(detail, { exact: false })).toBeVisible();
  await expect
    .element(screen.getByText(/to enable change request features/u))
    .not.toBeInTheDocument();
});

it("shows the verified tenant once signed in, and no token field", async () => {
  await using screen = await show({
    status: "available",
    auth: { status: "authenticated", account: "corp" },
  });
  await expect.element(screen.getByText("RiparianAi", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/Authenticated as/u)).toBeVisible();
  await expect.element(screen.getByLabelText(/token/iu)).not.toBeInTheDocument();
});

it("offers RiparianAi by default and turns it off from its switch", async () => {
  const mutate = vi.fn(async () => ({ _tag: "Success", value: {} }));
  await vi.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await show({
        status: "available",
        auth: { status: "authenticated", account: "corp" },
      });
      const toggle = screen.getByRole("switch", {
        name: "Offer RiparianAi when adding or publishing a project",
      });
      await expect.element(toggle).toBeChecked();
      await toggle.click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: { patch: { offeredSourceControlProviders: { riparian: false } } },
      });
    },
  );
});
