// oxlint-disable effecttsgo/node-builtin-import -- Runs a real Git smart-HTTP server and `git` itself.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { RiparianEndpointPolicy } from "@t3tools/source-control-riparian/server/config";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  credentialHelperCommand,
  gitSubcommand,
  riparianGitCredentialConfig,
} from "./gitCredentialEnv.ts";

const CLOUD: RiparianEndpointPolicy = { onPrem: false, serverBaseUrl: null };
const ON_PREM: RiparianEndpointPolicy = { onPrem: true, serverBaseUrl: "https://git.corp.example" };
const HELPER = "!helper";
// oxlint-disable-next-line t3code/no-global-process-runtime -- Runs the real `git` on this machine.
const PLATFORM = process.platform;

const temps: string[] = [];
const tempDir = (prefix: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const raConfig = (hosts: unknown) => {
  const dir = tempDir("ra-config-");
  NodeFS.writeFileSync(NodePath.join(dir, "hosts.json"), JSON.stringify(hosts), { mode: 0o600 });
  return dir;
};

const MIXED = {
  active_host: "app.riparian.ai",
  hosts: {
    "app.riparian.ai": { url: "https://app.riparian.ai", tenant: "acme", token: "rip_pat_CLOUD" },
    "git.corp.example": { url: "https://git.corp.example", token: "rip_pat_ONPREM" },
    "session.example": { url: "https://session.example", token: "rip_ses_SESSION" },
  },
};

const configEntries = (env: NodeJS.ProcessEnv) =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT ?? 0) }, (_, index) => [
    env[`GIT_CONFIG_KEY_${index}`],
    env[`GIT_CONFIG_VALUE_${index}`],
  ]);

describe("gitSubcommand", () => {
  it("skips Git's global options", () => {
    expect(gitSubcommand(["-c", "core.hooksPath=/x", "-C", "/repo", "push", "origin"])).toBe(
      "push",
    );
    expect(gitSubcommand(["--no-pager", "fetch"])).toBe("fetch");
    expect(gitSubcommand(["-c", "a=b"])).toBeUndefined();
  });
});

describe("credentialHelperCommand", () => {
  it("runs a single executable's own subcommand", () => {
    expect(
      credentialHelperCommand({
        platform: "darwin",
        executablePath: "/Applications/RA Code.app/t3",
        isExecutable: true,
        entryPath: "",
      }),
    ).toBe("!'/Applications/RA Code.app/t3' __git-credential-riparian");
  });

  it("runs the bundled and source entry scripts as Node, quoting spaces and quotes", () => {
    expect(
      credentialHelperCommand({
        platform: "darwin",
        executablePath: "/Applications/RA Code.app/Contents/MacOS/RA Code",
        isExecutable: false,
        entryPath: "/Applications/RA Code.app/Contents/Resources/server/dist/bin.mjs",
      }),
    ).toBe(
      "!NODE_OPTIONS= ELECTRON_RUN_AS_NODE=1 '/Applications/RA Code.app/Contents/MacOS/RA Code' '/Applications/RA Code.app/Contents/Resources/server/dist/bin.mjs' __git-credential-riparian",
    );
    expect(
      credentialHelperCommand({
        platform: "linux",
        executablePath: "/usr/bin/node",
        isExecutable: false,
        entryPath: "/home/o'brien/racode/apps/server/src/bin.ts",
      }),
    ).toBe(
      `!NODE_OPTIONS= ELECTRON_RUN_AS_NODE=1 '/usr/bin/node' '/home/o'\\''brien/racode/apps/server/src/bin.ts' __git-credential-riparian`,
    );
  });

  it("writes Windows paths with forward slashes for Git's sh", () => {
    expect(
      credentialHelperCommand({
        platform: "win32",
        executablePath: "C:\\Program Files\\RA Code\\RA Code.exe",
        isExecutable: false,
        entryPath: "C:\\Program Files\\RA Code\\resources\\server\\dist\\bin.mjs",
      }),
    ).toBe(
      "!NODE_OPTIONS= ELECTRON_RUN_AS_NODE=1 'C:/Program Files/RA Code/RA Code.exe' 'C:/Program Files/RA Code/resources/server/dist/bin.mjs' __git-credential-riparian",
    );
  });
});

describe("riparianGitCredentialConfig", () => {
  const config = (input: {
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly policy?: RiparianEndpointPolicy;
  }) =>
    riparianGitCredentialConfig({
      args: input.args,
      env: { RA_CONFIG_DIR: raConfig(MIXED), ...input.env },
      platform: "linux",
      policy: input.policy ?? CLOUD,
      helper: () => HELPER,
    });

  it("adds a helper for each API-token origin after inherited entries, for network commands only", () => {
    const env = config({
      args: ["push", "origin", "main"],
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "A" },
    });
    expect(env.GIT_CONFIG_COUNT).toBe("7");
    expect(
      configEntries({ GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "A", ...env }),
    ).toEqual([
      ["user.name", "A"],
      ["credential.https://app.riparian.ai.helper", ""],
      ["credential.https://app.riparian.ai.helper", HELPER],
      ["credential.https://app.riparian.ai.useHttpPath", "true"],
      ["credential.https://git.corp.example.helper", ""],
      ["credential.https://git.corp.example.helper", HELPER],
      ["credential.https://git.corp.example.useHttpPath", "true"],
    ]);
    expect(JSON.stringify(env)).not.toContain("rip_");
    expect(config({ args: ["status", "--porcelain"] })).toEqual({});
    expect(config({ args: ["commit", "-m", "x"] })).toEqual({});
  });

  it("On-Prem configures only its own server", () => {
    const env = config({ args: ["clone", "x"], policy: ON_PREM });
    expect(configEntries(env).map(([key]) => key)).toEqual([
      "credential.https://git.corp.example.helper",
      "credential.https://git.corp.example.helper",
      "credential.https://git.corp.example.useHttpPath",
    ]);
  });

  it("leaves Git alone when ra holds no API token", () => {
    expect(
      riparianGitCredentialConfig({
        args: ["fetch"],
        env: { RA_CONFIG_DIR: raConfig({ hosts: {} }) },
        platform: "linux",
        policy: CLOUD,
        helper: () => HELPER,
      }),
    ).toEqual({});
  });
});

interface GitResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Async, so the in-process Git server keeps answering while `git` waits on it. */
const git = (
  args: ReadonlyArray<string>,
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<GitResult> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("git", args, { ...options, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdin.end();
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

/** A Git smart-HTTP server that wants `password` as the Basic password, as Riparian's does. */
async function startGitServer(root: string, password: string) {
  const authorized = `Basic ${Buffer.from(`riparian:${password}`).toString("base64")}`;
  const seenPasswords: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    const header = request.headers.authorization ?? "";
    if (header.startsWith("Basic ")) {
      seenPasswords.push(Buffer.from(header.slice(6), "base64").toString().split(":")[1] ?? "");
    }
    if (header !== authorized) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="Riparian"' });
      response.end();
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const backend = NodeChildProcess.spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: "riparian",
        REQUEST_METHOD: request.method ?? "GET",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        ...(request.headers["content-encoding"]
          ? { HTTP_CONTENT_ENCODING: request.headers["content-encoding"] }
          : {}),
      },
    });
    request.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    backend.on("close", () => {
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      const headerText = output.subarray(0, split).toString();
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of headerText.split("\r\n")) {
        const [name, ...rest] = line.split(":");
        const value = rest.join(":").trim();
        if (name?.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else if (name) headers[name] = value;
      }
      response.writeHead(status, headers);
      response.end(output.subarray(split + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    seenPasswords,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Riparian Git credentials end to end", () => {
  it("clones and pushes over smart HTTP with the token only on Git's credential pipe", async () => {
    const token = "rip_pat_E2ESECRETTOKEN";
    const root = tempDir("riparian-git-root-");
    NodeFS.mkdirSync(NodePath.join(root, "acme"));
    await git(["init", "--bare", "--initial-branch=main", "acme/web.git"], {
      cwd: root,
      env: process.env,
    });
    const server = await startGitServer(root, token);
    try {
      const home = tempDir("riparian-git-home-");
      const raDir = raConfig({
        active_host: server.origin.slice("http://".length),
        hosts: {
          [server.origin.slice("http://".length)]: {
            url: server.origin,
            tenant: "acme",
            token,
          },
        },
      });
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: NodePath.join(home, ".gitconfig"),
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        RA_CONFIG_DIR: raDir,
      };
      const binPath = NodePath.resolve(import.meta.dirname, "../bin.ts");
      const withCredentials = (args: ReadonlyArray<string>) => ({
        ...env,
        ...riparianGitCredentialConfig({
          args,
          env,
          platform: PLATFORM,
          policy: CLOUD,
          helper: () =>
            credentialHelperCommand({
              platform: PLATFORM,
              executablePath: process.execPath,
              isExecutable: false,
              entryPath: binPath,
            }),
        }),
      });
      const work = tempDir("riparian-git-work-");
      const remote = `${server.origin}/acme/web.git`;
      const cloneArgs = ["clone", remote, "web"];
      const clone = await git(cloneArgs, { cwd: work, env: withCredentials(cloneArgs) });
      expect(clone.status, clone.stderr).toBe(0);
      const checkout = NodePath.join(work, "web");
      NodeFS.writeFileSync(NodePath.join(checkout, "README.md"), "hello\n");
      await git(["add", "README.md"], { cwd: checkout, env });
      const commit = await git(
        ["-c", "user.name=RA", "-c", "user.email=ra@example.test", "commit", "-m", "init"],
        { cwd: checkout, env },
      );
      expect(commit.status, commit.stderr).toBe(0);
      const pushArgs = ["push", "origin", "HEAD:main"];
      const push = await git(pushArgs, { cwd: checkout, env: withCredentials(pushArgs) });
      expect(push.status, push.stderr).toBe(0);

      const remoteRef = await git(["rev-parse", "main"], {
        cwd: NodePath.join(root, "acme/web.git"),
        env,
      });
      expect(remoteRef.stdout.trim()).toBe(
        (await git(["rev-parse", "HEAD"], { cwd: checkout, env })).stdout.trim(),
      );
      expect(server.seenPasswords).toContain(token);
      // Nowhere on disk, in argv, in the environment or in Git's output.
      const gitConfig = NodeFS.readFileSync(NodePath.join(checkout, ".git/config"), "utf8");
      expect(gitConfig).toContain(remote);
      for (const text of [
        gitConfig,
        JSON.stringify(cloneArgs),
        JSON.stringify(pushArgs),
        JSON.stringify(withCredentials(pushArgs)),
        clone.stdout,
        clone.stderr,
        push.stdout,
        push.stderr,
      ]) {
        expect(text).not.toContain(token);
      }
      expect(NodeFS.existsSync(NodePath.join(home, ".git-credentials"))).toBe(false);

      // An On-Prem build pinned to another server never hands this one the token.
      const pinnedArgs = ["ls-remote", remote];
      const pinned = await git(pinnedArgs, {
        cwd: work,
        env: {
          ...env,
          RIPARIAN_EDITION: "onprem",
          RIPARIAN_SERVER_URL: "https://git.corp.example",
          ...riparianGitCredentialConfig({
            args: pinnedArgs,
            env,
            platform: PLATFORM,
            policy: CLOUD,
            helper: () =>
              credentialHelperCommand({
                platform: PLATFORM,
                executablePath: process.execPath,
                isExecutable: false,
                entryPath: binPath,
              }),
          }),
        },
      });
      expect(pinned.status).not.toBe(0);
    } finally {
      await server.close();
    }
  });
});
