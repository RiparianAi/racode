import { afterEach, describe, expect, it } from "vite-plus/test";

import type { RiparianEndpointPolicy } from "./RiparianConfig.ts";
import { answerGitCredential, parseGitCredentialRequest } from "./RiparianGitCredential.ts";
import { MIXED_HOSTS, ON_PREM_POLICY, writeHosts } from "./testing.ts";

const CLOUD: RiparianEndpointPolicy = { onPrem: false, serverBaseUrl: null };
const dirs: string[] = [];
const context = (hosts: unknown, policy = CLOUD, env: Record<string, string> = {}) => {
  const dir = writeHosts(hosts);
  dirs.push(dir);
  return { env: { RA_CONFIG_DIR: dir, ...env }, platform: "linux" as const, policy };
};
afterEach(async () => {
  const fs = await import("node:fs");
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const request = (fields: Record<string, string>) =>
  `${Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n\n`;

describe("parseGitCredentialRequest", () => {
  it("reads Git's key=value lines and rejects injected line breaks", () => {
    expect(
      parseGitCredentialRequest(
        request({ protocol: "https", host: "App.Riparian.ai", path: "a/b.git" }),
      ),
    ).toEqual({ protocol: "https", host: "app.riparian.ai", path: "a/b.git" });
    expect(parseGitCredentialRequest("protocol=https\nhost=a\rb\n\n")).toBeNull();
    expect(parseGitCredentialRequest(request({ protocol: "ssh", host: "a" }))).toBeNull();
    expect(parseGitCredentialRequest("garbage\n")).toBeNull();
  });
});

describe("answerGitCredential", () => {
  it("answers get with ra's API token for that exact origin only", () => {
    const ctx = context(MIXED_HOSTS);
    expect(
      answerGitCredential(
        "get",
        request({ protocol: "https", host: "app.riparian.ai", path: "acme/web.git" }),
        ctx,
      ),
    ).toBe("username=riparian\npassword=rip_pat_CLOUDSECRET\n");
    for (const host of ["app.riparian.ai.evil.test", "app.riparian.ai:8443", "github.com"]) {
      expect(
        answerGitCredential("get", request({ protocol: "https", host, path: "acme/web.git" }), ctx),
        host,
      ).toBe("");
    }
    // Plain HTTP to the same name is another origin.
    expect(
      answerGitCredential("get", request({ protocol: "http", host: "app.riparian.ai" }), ctx),
    ).toBe("");
  });

  it("never answers for Cloud from an On-Prem build, even when ra is signed in to it", () => {
    const ctx = context(MIXED_HOSTS, ON_PREM_POLICY);
    expect(
      answerGitCredential(
        "get",
        request({ protocol: "https", host: "app.riparian.ai", path: "acme/web.git" }),
        ctx,
      ),
    ).toBe("");
    expect(
      answerGitCredential(
        "get",
        request({ protocol: "https", host: "git.corp.example", path: "corp/api.git" }),
        ctx,
      ),
    ).toBe("username=riparian\npassword=rip_pat_ONPREMSECRET\n");
  });

  it("checks a tenant-bound login's tenant, and trusts the server's binding otherwise", () => {
    const ctx = context(MIXED_HOSTS);
    expect(
      answerGitCredential(
        "get",
        request({ protocol: "https", host: "app.riparian.ai", path: "other/web.git" }),
        ctx,
      ),
    ).toBe("");
    expect(
      answerGitCredential("get", request({ protocol: "https", host: "app.riparian.ai" }), ctx),
    ).toBe("");
    // `ra auth login` without --tenant saves "", so any tenant path is the server's to check.
    expect(
      answerGitCredential(
        "get",
        request({ protocol: "https", host: "git.corp.example", path: "corp/api.git" }),
        ctx,
      ),
    ).toContain("password=rip_pat_ONPREMSECRET");
  });

  it("refuses session tokens, which the git server rejects and helpers must not keep", () => {
    const ctx = context({
      active_host: "app.riparian.ai",
      hosts: { "app.riparian.ai": { url: "https://app.riparian.ai", token: "rip_ses_x" } },
    });
    expect(
      answerGitCredential("get", request({ protocol: "https", host: "app.riparian.ai" }), ctx),
    ).toBe("");
  });

  it("does nothing for store and erase, so a rejected push keeps ra's login", () => {
    const ctx = context(MIXED_HOSTS);
    const fields = request({
      protocol: "https",
      host: "app.riparian.ai",
      path: "acme/web.git",
      username: "riparian",
      password: "rip_pat_CLOUDSECRET",
    });
    expect(answerGitCredential("erase", fields, ctx)).toBe("");
    expect(answerGitCredential("store", fields, ctx)).toBe("");
    expect(
      answerGitCredential(
        "get",
        request({ protocol: "https", host: "app.riparian.ai", path: "acme/web.git" }),
        ctx,
      ),
    ).toContain("rip_pat_CLOUDSECRET");
  });
});
