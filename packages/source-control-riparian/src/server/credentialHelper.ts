/**
 * The `__git-credential-riparian` subcommand Git runs as a credential helper. It loads only Node
 * built-ins, reads the request from stdin, prints an answer or nothing, and never writes stderr,
 * so a token can't reach Git's output or RA Code's logs.
 *
 * @module source-control-riparian/server/credentialHelper
 */
// @effect-diagnostics nodeBuiltinImport:off -- Git runs this before any Effect runtime exists.
/* oxlint-disable t3code/no-global-process-runtime -- A standalone process: these are its own streams. */
import { answerGitCredential } from "./RiparianGitCredential.ts";
import type { RiparianEndpointPolicy } from "./RiparianConfig.ts";

const MAX_REQUEST_BYTES = 64 * 1024;

async function readRequest(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.byteLength;
    if (size > MAX_REQUEST_BYTES) return "";
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runGitCredentialHelper(input: {
  readonly action: string;
  readonly policy: RiparianEndpointPolicy;
}): Promise<void> {
  try {
    const request = await readRequest(process.stdin);
    const answer = answerGitCredential(input.action, request, {
      env: process.env,
      platform: process.platform,
      policy: input.policy,
    });
    if (answer !== "") process.stdout.write(answer);
  } catch {
    // Git treats silence as "no credential", which is the safe answer to any failure.
  }
}
