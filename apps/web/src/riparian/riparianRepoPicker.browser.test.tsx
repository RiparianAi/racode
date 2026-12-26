// oxlint-disable t3code/no-mock-soup-in-tests -- RIP-260 provider UI tests stub the query and scope modules; migrate to e2e scenarios later.
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { act, render } from "../../test/render";
import { CommandPalette } from "../components/CommandPalette";
import { openCommandPalette } from "../commandPaletteBus";
import { primaryServerKeybindingsAtom } from "../state/server";
import { sourceControlEnvironment } from "../state/sourceControl";

const REPOSITORIES = [
  {
    nameWithOwner: "acme/web",
    name: "web",
    url: "https://app.riparian.ai/acme/web.git",
    sshUrl: "https://app.riparian.ai/acme/web.git",
    description: "Marketing site",
    defaultBranch: "main",
  },
  {
    nameWithOwner: "acme/api",
    name: "api",
    url: "https://app.riparian.ai/acme/api.git",
    sshUrl: "https://app.riparian.ai/acme/api.git",
    description: null,
    defaultBranch: "main",
  },
];

const state = vi.hoisted(() => ({
  lookupRepository: vi.fn(),
  listing: null as unknown,
}));

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ scratchEnvironmentId: () => null }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: async () => undefined,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success", value: {} }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository
      ? state.lookupRepository
      : async () => ({ _tag: "Success", value: { entries: [] } }),
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/" },
          newProjectsRoot: "/workspace/",
        },
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => [],
  useThreadShells: () => [],
  useVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const listing = sourceControlEnvironment.repositories({
      environmentId: EnvironmentId.make("local"),
      input: { provider: "riparian" as never },
    });
    if (atom === listing) return { data: state.listing, isPending: state.listing === null };
    return {
      data: {
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "riparian",
            label: "RiparianAi",
            executable: "ra",
            status: "available",
            version: Option.none(),
            installHint: "Install ra",
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.some("acme"),
              host: Option.some("app.riparian.ai"),
              detail: Option.none(),
            },
          },
        ],
      },
      isLoading: false,
      isPending: false,
    };
  },
}));
vi.mock("../components/settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

const listed = (repositories = REPOSITORIES) => ({ provider: "riparian", repositories });

async function openRiparianStep() {
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("RiparianAi repository", { exact: true }).click();
}

function setup(listing: unknown = listed()) {
  state.listing = listing;
  state.lookupRepository.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      provider: "riparian",
      nameWithOwner: "acme/web",
      url: REPOSITORIES[0]!.url,
      sshUrl: REPOSITORIES[0]!.sshUrl,
    },
  });
}

it("lists the tenant's repositories and clones the highlighted one without a lookup", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await openRiparianStep();
  await expect.element(page.getByText("acme/web", { exact: true })).toBeVisible();
  await expect.element(page.getByText("acme/api", { exact: true })).toBeVisible();

  await page.getByRole("combobox").fill("api");
  await expect.element(page.getByText("acme/web", { exact: true })).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("combobox"))
    .toHaveValue(expect.stringContaining("/workspace/"));
  await expect.element(page.getByText("acme/api", { exact: true })).toBeVisible();
  await expect.element(page.getByText(REPOSITORIES[1]!.url, { exact: true })).toBeVisible();
  expect(state.lookupRepository).not.toHaveBeenCalled();
});

it("looks up the typed repository when no listed one is highlighted", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await openRiparianStep();
  await page.getByRole("combobox").fill("acme/web");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(state.lookupRepository).toHaveBeenCalledWith({
      environmentId: "local",
      input: { provider: "riparian", repository: "acme/web" },
    }),
  );
});

it("leaves Enter to the input method while a composition is confirmed", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await openRiparianStep();
  await page.getByRole("combobox").fill("ウェブ");
  const input = page.getByRole("combobox").element();
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
  });
  expect(state.lookupRepository).not.toHaveBeenCalled();
  await expect.element(page.getByRole("combobox")).toHaveValue("ウェブ");
});

it("shows no rows while the list loads, and none after going back", async () => {
  setup(null);
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await openRiparianStep();
  await expect.element(page.getByText("Loading repositories…")).toBeVisible();
  await page.getByRole("combobox").fill("");
  await userEvent.keyboard("{Backspace}");
  state.listing = listed();
  await expect.element(page.getByText("RiparianAi repository", { exact: true })).toBeVisible();
  await expect.element(page.getByText("acme/web", { exact: true })).not.toBeInTheDocument();
});
