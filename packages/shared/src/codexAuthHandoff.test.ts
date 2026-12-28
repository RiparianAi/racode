import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  codexAuthorizationRequest,
  codexAuthDeliveryUrl,
  codexAuthHandoffUrl,
  codexCallbackUrl,
  readCodexAuthDelivery,
  readCodexAuthHandoff,
} from "./codexAuthHandoff.ts";

const authorizationUrl = () => {
  const url = new URL("https://auth.openai.com/api/accounts/authorize");
  url.search = new URLSearchParams({
    client_id: "dynamic_agent_client",
    response_type: "code",
    redirect_uri: "http://127.0.0.1:54213/auth/callback",
    state: "a".repeat(43),
    code_challenge_method: "S256",
    code_challenge: "b".repeat(43),
  }).toString();
  return url.toString();
};
const input = {
  authorizationUrl: authorizationUrl(),
  returnUrl: "https://code.riparianai.dev/welcome#agents:remote-environment",
  environmentId: EnvironmentId.make("remote-environment"),
  instanceId: ProviderInstanceId.make("work-codex"),
  flowId: "flow-one",
};
const callbackUrl = `http://127.0.0.1:54213/auth/callback?state=${"a".repeat(43)}&code=one-time-code&client_id=oaiapp_test`;

describe("Codex desktop handoff", () => {
  it("keeps the hosted return route, account, and environment with the code in a fragment", () => {
    expect(readCodexAuthHandoff(codexAuthHandoffUrl(input), false)).toEqual(input);
    const delivery = codexAuthDeliveryUrl(input, callbackUrl);
    expect(new URL(delivery).search).toBe("");
    expect(readCodexAuthDelivery(delivery)).toEqual({
      callbackUrl,
      environmentId: input.environmentId,
      instanceId: input.instanceId,
      flowId: input.flowId,
      returnHash: "#agents:remote-environment",
      returnUrl: input.returnUrl,
    });
  });
  it.each(["https://code.riparian.ai", "https://riparian.example.com", "http://10.0.0.5:8080"])(
    "carries a sign-in back to %s only where that origin is trusted",
    (origin) => {
      const trusted = { allowedOrigins: [origin], allowDefaultHostedOrigin: false };
      const hosted = { ...input, returnUrl: `${origin}/welcome#agents:remote-environment` };
      const link = codexAuthHandoffUrl(hosted);
      expect(readCodexAuthHandoff(link, false, trusted)).toEqual(hosted);
      expect(readCodexAuthHandoff(link, false)).toBeUndefined();
      const delivery = codexAuthDeliveryUrl(hosted, callbackUrl, trusted);
      expect(() => codexAuthDeliveryUrl(hosted, callbackUrl)).toThrow();
      expect(readCodexAuthDelivery(delivery, trusted)?.returnUrl).toBe(hosted.returnUrl);
      expect(readCodexAuthDelivery(delivery)).toBeUndefined();
    },
  );
  it("refuses the Cloud hosted app where it is not allowed", () => {
    const onPrem = { allowDefaultHostedOrigin: false };
    expect(readCodexAuthHandoff(codexAuthHandoffUrl(input), false, onPrem)).toBeUndefined();
    expect(() => codexAuthDeliveryUrl(input, callbackUrl, onPrem)).toThrow();
    const delivery = codexAuthDeliveryUrl(input, callbackUrl);
    expect(readCodexAuthDelivery(delivery, onPrem)).toBeUndefined();
  });
  it("hands RA Code On-Prem sign-ins to its own scheme", () => {
    const onPrem = { ...input, returnUrl: "racode-onprem://app/welcome#agents:remote-environment" };
    const link = codexAuthHandoffUrl(onPrem, false, "onprem");
    expect(new URL(link).protocol).toBe("racode-onprem:");
    expect(readCodexAuthHandoff(link, false)).toEqual(onPrem);
    expect(readCodexAuthHandoff(link, true)).toBeUndefined();
    const devLink = codexAuthHandoffUrl(onPrem, true, "onprem");
    expect(new URL(devLink).protocol).toBe("racode-onprem-dev:");
    expect(readCodexAuthHandoff(devLink, true)).toEqual(onPrem);
  });
  it("hands RA Code Cloud sign-ins to its own scheme and still reads legacy links", () => {
    const link = codexAuthHandoffUrl(input);
    expect(new URL(link).protocol).toBe("racode:");
    expect(readCodexAuthHandoff(link.replace("racode:", "t3code:"), false)).toEqual(input);
    const devLink = codexAuthHandoffUrl(input, true);
    expect(new URL(devLink).protocol).toBe("racode-dev:");
    expect(readCodexAuthHandoff(devLink, true)).toEqual(input);
    expect(readCodexAuthHandoff(devLink.replace("racode-dev:", "t3code-dev:"), true)).toEqual(
      input,
    );
  });
  it("rejects other handlers, schemes, arbitrary return sites, and non-OpenAI authorization", () => {
    const link = codexAuthHandoffUrl(input);
    expect(readCodexAuthHandoff(link, true)).toBeUndefined();
    expect(readCodexAuthHandoff(link.replace("auth/codex", "auth/other"), false)).toBeUndefined();
    expect(
      readCodexAuthHandoff(
        codexAuthHandoffUrl({ ...input, returnUrl: "https://attacker.example/welcome" }),
        false,
      ),
    ).toBeUndefined();
    expect(
      readCodexAuthHandoff(
        codexAuthHandoffUrl({
          ...input,
          authorizationUrl: input.authorizationUrl.replace("auth.openai.com", "attacker.example"),
        }),
        false,
      ),
    ).toBeUndefined();
  });
  it("rejects duplicated authorization parameters and non-loopback callback addresses", () => {
    expect(() =>
      codexAuthorizationRequest(
        input.authorizationUrl + "&redirect_uri=http://localhost:1/auth/callback",
      ),
    ).toThrow();
    const url = new URL(input.authorizationUrl);
    url.searchParams.set("redirect_uri", "http://localhost:54213/auth/callback");
    expect(() => codexAuthorizationRequest(url.toString())).toThrow();
    url.searchParams.set("redirect_uri", "https://attacker.example/auth/callback");
    expect(() => codexAuthorizationRequest(url.toString())).toThrow();
    expect(() => codexAuthDeliveryUrl(input, callbackUrl + "&state=another")).toThrow();
  });
});

describe("pasted Codex callback", () => {
  const { redirectUri, state } = codexAuthorizationRequest(input.authorizationUrl);
  const copied = callbackUrl.slice("http://".length);

  it("accepts a callback copied without its scheme", () => {
    expect(codexCallbackUrl(copied, redirectUri, state).toString()).toBe(callbackUrl);
  });
  it("still rejects a scheme-less callback for another address or sign-in", () => {
    expect(() =>
      codexCallbackUrl(copied.replace("127.0.0.1", "localhost"), redirectUri, state),
    ).toThrow();
    expect(() => codexCallbackUrl(copied.replace("54213", "54214"), redirectUri, state)).toThrow();
    expect(() => codexCallbackUrl(`${copied}&state=another`, redirectUri, state)).toThrow();
  });
});
