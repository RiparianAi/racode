import type { DesktopUpdateChannel } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { UpdateTrackSwitchDialog } from "./UpdateTrackSwitchDialog";

it("reads the track's release from the app's signed feed, never npm", async () => {
  const inspectUpdateChannel = vi.fn(async (_channel: DesktopUpdateChannel) => {
    throw new Error("This build has no update signing key, so it can't verify updates.");
  });
  using _bridge = stubGlobal("desktopBridge", { inspectUpdateChannel });
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  using _fetch = { [Symbol.dispose]: () => fetchSpy.mockRestore() };

  await using screen = await render(
    <UpdateTrackSwitchDialog channel="nightly" onClose={() => undefined} />,
  );

  await expect
    .element(
      screen.getByText(
        "Could not read the Nightly release from this app's update feed. This build has no update signing key, so it can't verify updates.",
      ),
    )
    .toBeVisible();
  expect(inspectUpdateChannel).toHaveBeenCalledWith("nightly");
  expect(
    fetchSpy.mock.calls.filter(([input]) => String(input).includes("registry.npmjs.org")),
  ).toEqual([]);
});
