import { describe, expect, it } from "vite-plus/test";
import {
  cloudAuthReturnUrlOptions,
  onPremAuthReturnUrlOptions,
  providerAuthReturnUrl,
} from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["t3code", "racode", "racode-onprem", "racode-onprem-dev"])(
    "returns to %s Welcome and the selected settings instance",
    (scheme) => {
      expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
    },
  );
  it.each([
    "t3code://attacker/welcome",
    "racode-onprem://attacker/welcome",
    "racode-onprem-evil://app/welcome",
    "t3code://app/welcome/../evil",
    "https://attacker.example/welcome",
    "https://code.riparian.ai/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());

  it.each(["https://code.riparianai.dev", "https://riparian.example.com", "http://10.0.0.5:8080"])(
    "returns to a configured %s and strips everything but known parameters",
    (origin) => {
      const options = { allowedOrigins: [null, undefined, origin] };
      expect(
        providerAuthReturnUrl(
          `${origin}/settings/providers?instanceId=work&code=secret#token`,
          options,
        ),
      ).toBe(`${origin}/settings/providers?instanceId=work`);
      expect(
        providerAuthReturnUrl(`${origin}/welcome?instanceId=work#agents:machine-id`, options),
      ).toBe(`${origin}/welcome#agents:machine-id`);
      expect(providerAuthReturnUrl(`${origin}/other`, options)).toBeUndefined();
    },
  );

  it.each([
    "http://code.riparianai.dev/welcome",
    "https://code.riparianai.dev.evil.com/welcome",
    "https://evil.code.riparianai.dev/welcome",
    "https://code.riparianai.dev:8443/welcome",
    "https://user:pass@code.riparianai.dev/welcome",
    "https://code.riparianai.dev@evil.com/welcome",
  ])("rejects %s when only the Stage origin is configured", (url) =>
    expect(
      providerAuthReturnUrl(url, { allowedOrigins: ["https://code.riparianai.dev"] }),
    ).toBeUndefined(),
  );

  it.each([
    "https://riparian.example.com/base",
    "https://user:pass@riparian.example.com",
    "https://riparian.example.com?x=1",
    "http://riparian.example.com",
    "not a url",
  ])("ignores the invalid configured origin %s", (allowed) => {
    for (const scheme of ["https", "http"]) {
      expect(
        providerAuthReturnUrl(`${scheme}://riparian.example.com/welcome`, {
          allowedOrigins: [allowed],
        }),
      ).toBeUndefined();
    }
  });

  it("trusts only the Riparian default hosted app when allowed", () => {
    expect(providerAuthReturnUrl("https://app.t3.codes/welcome")).toBeUndefined();
    const url = "https://code.riparianai.dev/welcome";
    expect(providerAuthReturnUrl(url)).toBe(url);
    expect(providerAuthReturnUrl(url, { allowDefaultHostedOrigin: false })).toBeUndefined();
  });

  it("limits Cloud to an HTTPS or loopback hosted app", () => {
    expect(cloudAuthReturnUrlOptions(" https://code.riparianai.dev/ ")).toEqual({
      allowedOrigins: ["https://code.riparianai.dev"],
      allowDefaultHostedOrigin: true,
    });
    expect(cloudAuthReturnUrlOptions("http://localhost:5173").allowedOrigins).toEqual([
      "http://localhost:5173",
    ]);
    for (const value of [
      undefined,
      "",
      "http://code.riparianai.dev",
      "http://10.0.0.5:8080",
      "http://riparian.internal",
      "https://user:pass@code.riparianai.dev",
      "https://code.riparianai.dev/app",
    ]) {
      expect(cloudAuthReturnUrlOptions(value).allowedOrigins, value).toEqual([]);
    }
  });

  it("limits On-Prem to its Riparian server and never an upstream host", () => {
    expect(onPremAuthReturnUrlOptions("http://10.0.0.5:8080/")).toEqual({
      allowedOrigins: ["http://10.0.0.5:8080"],
      allowDefaultHostedOrigin: false,
    });
    for (const value of [null, "", "https://app.t3.codes", "http://riparian.example.com"]) {
      expect(onPremAuthReturnUrlOptions(value), String(value)).toEqual({
        allowedOrigins: [],
        allowDefaultHostedOrigin: false,
      });
    }
  });
});
