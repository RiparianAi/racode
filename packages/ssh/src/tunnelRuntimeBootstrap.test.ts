// oxlint-disable effecttsgo/node-builtin-import -- runs the remote runner against a real local HTTP feed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as SshTunnel from "./tunnel.ts";

const VERSION = "1.2.4";
const ARCHIVE_NAME = `t3-${VERSION}-linux-x64.tar.gz`;
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const keyPair = () => {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return { pem: publicKey.export({ format: "pem", type: "spki" }).toString(), privateKey };
};
const trusted = keyPair();

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = (prefix: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A release archive whose `t3` prints its version, stamped as `edition`. */
const buildArchive = (edition: string, clientEdition = edition) => {
  const root = tempDir("racode-archive-");
  const top = NodePath.join(root, `t3-${VERSION}`);
  NodeFS.mkdirSync(NodePath.join(top, "client"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(top, "t3"),
    `#!/bin/sh\ncase "$1" in --version) echo "t3 v${VERSION}" ;; *) echo "archive t3 $*" ;; esac\n`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(NodePath.join(top, "riparian-edition.json"), `{"edition":"${edition}"}\n`);
  NodeFS.writeFileSync(
    NodePath.join(top, "client", "riparian-edition.json"),
    `{"edition":"${clientEdition}"}\n`,
  );
  const archive = NodePath.join(root, ARCHIVE_NAME);
  NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", root, `t3-${VERSION}`]);
  return NodeFS.readFileSync(archive);
};

const signedChecksums = (archive: Buffer, signer = trusted) => {
  const checksums = Buffer.from(
    `${NodeCrypto.createHash("sha256").update(archive).digest("hex")}  ${ARCHIVE_NAME}\n`,
  );
  const signature = NodeCrypto.sign("sha256", checksums, signer.privateKey).toString("base64");
  return { checksums, signature: Buffer.from(`${signature}\n`) };
};

const serve = async (routes: Record<string, (response: NodeHttp.ServerResponse) => void>) => {
  const requests: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push(request.url ?? "");
    const route = routes[request.url ?? ""];
    if (route) route(response);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${port}`, requests };
};

const body =
  (data: Buffer | string, status = 200, headers: Record<string, string> = {}) =>
  (response: NodeHttp.ServerResponse) => {
    response.writeHead(status, headers).end(data);
  };

/** Runs the runner as a Linux x64 host would, with the machine's own curl, tar and openssl. */
const runRunner = async (
  options: SshTunnel.RemoteT3RunnerOptions,
  home = tempDir("racode-home-"),
) => {
  const root = tempDir("racode-runner-");
  const bin = NodePath.join(root, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(
    NodePath.join(bin, "uname"),
    `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n`,
    { mode: 0o755 },
  );
  const runner = NodePath.join(root, "run-t3.sh");
  NodeFS.writeFileSync(
    runner,
    SshTunnel.buildRemoteT3RunnerScript({ archiveVersion: VERSION, ...options }),
  );
  const child = NodeChildProcess.spawn("sh", [runner, "serve"], {
    env: { HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stdout, stderr, home };
};

const feedRoutes = (archive: Buffer, signed = signedChecksums(archive)) => ({
  "/releases/t3code/stable/SHA256SUMS": body(signed.checksums),
  "/releases/t3code/stable/SHA256SUMS.sig": body(signed.signature),
  [`/releases/t3code/stable/${ARCHIVE_NAME}`]: body(archive),
});

describe.skipIf(windowsHost)("remote runtime bootstrap from a Riparian feed", () => {
  it("installs a signed, edition-stamped archive and reuses it only while both stamps match", async () => {
    const feed = await serve(feedRoutes(buildArchive("cloud")));
    const options = {
      releaseFeedUrl: `${feed.origin}/releases/t3code/stable`,
      releasePublicKeys: [trusted.pem],
      riparianEdition: "cloud" as const,
    };
    const first = await runRunner(options);
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);
    expect(first.stdout).toBe("archive t3 serve\n");
    // Flat channel folder, signature checked before the archive is fetched.
    expect(feed.requests).toEqual([
      "/releases/t3code/stable/SHA256SUMS",
      "/releases/t3code/stable/SHA256SUMS.sig",
      `/releases/t3code/stable/${ARCHIVE_NAME}`,
    ]);

    const runtime = NodePath.join(first.home, ".racode/runtime/versions", VERSION);
    const again = await runRunner(options, first.home);
    expect(again.status).toBe(0);
    expect(feed.requests).toHaveLength(3);

    // A cached runtime missing its web client's stamp is downloaded again, never reused.
    NodeFS.rmSync(NodePath.join(runtime, "client", "riparian-edition.json"));
    const restamped = await runRunner(options, first.home);
    expect(restamped.status).toBe(0);
    expect(feed.requests).toHaveLength(6);
  });

  it("refuses an archive whose executable or web client names another edition", async () => {
    for (const archive of [buildArchive("onprem"), buildArchive("cloud", "onprem")]) {
      const feed = await serve(feedRoutes(archive));
      const result = await runRunner({
        releaseFeedUrl: `${feed.origin}/releases/t3code/stable`,
        releasePublicKeys: [trusted.pem],
        riparianEdition: "cloud",
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("is not a build of this app edition");
      expect(result.stdout).toBe("");
    }
  });

  it("refuses checksums no trusted key signed, before fetching the archive", async () => {
    const archive = buildArchive("onprem");
    const feed = await serve(feedRoutes(archive, signedChecksums(archive, keyPair())));
    const result = await runRunner({
      releaseFeedUrl: `${feed.origin}/releases/t3code/stable`,
      releasePublicKeys: [trusted.pem],
      riparianEdition: "onprem",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not signed by a trusted release key");
    expect(feed.requests).not.toContain(`/releases/t3code/stable/${ARCHIVE_NAME}`);
  });

  it("never follows a redirect off the feed", async () => {
    const archive = buildArchive("cloud");
    const spy = await serve(feedRoutes(archive));
    const feed = await serve({
      "/releases/t3code/stable/SHA256SUMS": body("", 302, {
        location: `${spy.origin}/releases/t3code/stable/SHA256SUMS`,
      }),
      "/releases/t3code/stable/SHA256SUMS.sig": body(signedChecksums(archive).signature),
    });
    const result = await runRunner({
      releaseFeedUrl: `${feed.origin}/releases/t3code/stable`,
      releasePublicKeys: [trusted.pem],
      riparianEdition: "cloud",
    });
    expect(result.status).not.toBe(0);
    expect(spy.requests).toEqual([]);
  });

  it("makes no request without a feed or a release key", async () => {
    const feed = await serve(feedRoutes(buildArchive("onprem")));
    const unconfigured = await runRunner({
      releaseFeedUrl: null,
      releaseUnavailableReason: "RA Code On-Prem updates only from its Riparian server.",
      releasePublicKeys: [trusted.pem],
      riparianEdition: "onprem",
    });
    expect(unconfigured.status).not.toBe(0);
    expect(unconfigured.stderr).toContain("only from its Riparian server");
    const keyless = await runRunner({
      releaseFeedUrl: `${feed.origin}/releases/t3code/stable`,
      releasePublicKeys: [],
      riparianEdition: "onprem",
    });
    expect(keyless.status).not.toBe(0);
    expect(keyless.stderr).toContain("no release signing key");
    expect(feed.requests).toEqual([]);
  });
});
