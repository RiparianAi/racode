import {
  isMonochromeSourceControlIcon,
  type SourceControlDefinition,
} from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition as riparian } from "./definition.ts";

const definition: SourceControlDefinition = riparian;

const remote = (remoteUrl: string) => {
  const url = new URL(remoteUrl);
  return { remoteUrl, host: url.host.toLowerCase(), hostname: url.hostname.toLowerCase() };
};

describe("Riparian definition", () => {
  it("is named RiparianAi and keeps its stored kind", () => {
    expect(definition.kind).toBe("riparian");
    expect(definition.label).toBe("RiparianAi");
    expect(definition.pickerLabel).toBe("RiparianAi");
  });

  it("draws the On-Prem app icon in its own colours, so clients do not tint it", () => {
    expect(definition.icon !== null && isMonochromeSourceControlIcon(definition.icon)).toBe(false);
  });

  it("claims Riparian Cloud remotes on the API origin", () => {
    expect(definition.recognizeRemote(remote("https://app.riparian.ai/acme/web.git"))).toEqual({
      kind: "riparian",
      name: "RiparianAi",
      baseUrl: "https://app.riparian.ai",
    });
    expect(
      definition.recognizeRemote(remote("https://APP.riparianai.dev/acme/web.git"))?.baseUrl,
    ).toBe("https://app.riparianai.dev");
  });

  it("leaves other hosts, look-alikes and On-Prem servers to the server driver", () => {
    for (const url of [
      "https://github.com/acme/web.git",
      "https://riparian.ai/acme/web.git",
      "https://app.riparian.ai.evil.test/acme/web.git",
      "https://git.corp.example/acme/web.git",
    ]) {
      expect(definition.recognizeRemote(remote(url)), url).toBeNull();
    }
  });

  it("clones over HTTPS, lists repositories, and has no change requests", () => {
    expect(definition.defaultCloneTransport).toBe("https");
    expect(definition.supportsRepositoryListing).toBe(true);
    expect(definition.publicHost).toBeNull();
    expect(definition.changeRequestActions.size).toBe(0);
    expect(definition.parseChangeRequestUrl(new URL("https://app.riparian.ai/a/b/pull/1"))).toBe(
      null,
    );
  });

  it("places new repositories under the verified tenant only", () => {
    expect(definition.newRepositoryOwner("acme")).toEqual({ owner: "acme" });
    expect(definition.newRepositoryOwner(null)).toBeNull();
  });

  it("keeps tokens out of RA Code settings: `ra` holds them", () => {
    expect(definition.settings).toBeUndefined();
    expect(definition.credentials).toBeUndefined();
  });
});
