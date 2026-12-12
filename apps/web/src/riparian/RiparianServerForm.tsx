import { normalizeRiparianServerUrl } from "@t3tools/shared/riparianEdition";
import { T, useGT } from "gt-react";
import { useState, type FormEvent } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

type ProbeState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" | "reachable" | "unreachable"; readonly serverUrl: string };

/** A Riparian server answers its status check with a JSON object, signed in or not. */
function isRiparianStatusReply(reply: { readonly status: number; readonly body: string }) {
  if (!((reply.status >= 200 && reply.status < 300) || reply.status === 401)) return false;
  try {
    const parsed: unknown = JSON.parse(reply.body);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Edits RA Code On-Prem's Riparian server and optional relay. Saving hands both to the desktop
 * host, which validates them, stores them and restarts the app to connect.
 */
export function RiparianServerForm({
  initialServerUrl = "",
  initialRelayUrl = "",
  onCancel,
  onSkip,
}: {
  readonly initialServerUrl?: string;
  readonly initialRelayUrl?: string;
  readonly onCancel?: () => void;
  readonly onSkip?: () => void;
}) {
  const gt = useGT();
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [relayUrl, setRelayUrl] = useState(
    initialRelayUrl === initialServerUrl ? "" : initialRelayUrl,
  );
  const [showRelay, setShowRelay] = useState(relayUrl !== "");
  const [lastProbe, setProbe] = useState<ProbeState>({ kind: "idle" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedServer = normalizeRiparianServerUrl(serverUrl);
  const normalizedRelay = relayUrl.trim() === "" ? null : normalizeRiparianServerUrl(relayUrl);
  const serverInvalid = serverUrl.trim() !== "" && normalizedServer === null;
  const relayInvalid = relayUrl.trim() !== "" && normalizedRelay === null;
  const canSubmit = normalizedServer !== null && !relayInvalid && !saving;
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  // A check answers only for the address it was made for, even if it finishes after an edit.
  const probe =
    lastProbe.kind !== "idle" && lastProbe.serverUrl === normalizedServer
      ? lastProbe
      : ({ kind: "idle" } as const);

  const checkServer = async () => {
    const request = bridge?.riparianAuthRequest;
    if (!request || normalizedServer === null) return;
    const checked = normalizedServer;
    setProbe({ kind: "checking", serverUrl: checked });
    try {
      const reply = await request({
        path: "/api/v1/auth/status",
        method: "GET",
        candidateServerUrl: checked,
      });
      setProbe({
        kind: isRiparianStatusReply(reply) ? "reachable" : "unreachable",
        serverUrl: checked,
      });
    } catch {
      setProbe({ kind: "unreachable", serverUrl: checked });
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const save = bridge?.setRiparianServerConfig;
    if (!save || !canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      // A change relaunches the app; saving the same values leaves the form open and usable.
      await save({ serverUrl: normalizedServer, relayUrl: normalizedRelay });
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message ? cause.message : gt`Could not save the server.`,
      );
    }
    setSaving(false);
  };

  return (
    <form className="space-y-3" onSubmit={(event) => void submit(event)}>
      <div className="space-y-1">
        <label htmlFor="riparian-server-url" className="block text-xs font-medium">
          <T>Riparian server URL</T>
        </label>
        <Input
          id="riparian-server-url"
          type="url"
          autoFocus
          spellCheck={false}
          value={serverUrl}
          disabled={saving}
          placeholder="https://riparian.example.com"
          aria-invalid={serverInvalid}
          onChange={(event) => setServerUrl(event.target.value)}
        />
        {serverInvalid ? (
          <p role="alert" className="text-xs text-destructive">
            <T>Use an HTTPS address, or HTTP on a private network, with no path.</T>
          </p>
        ) : null}
        {probe.kind === "reachable" ? (
          <p className="text-xs text-muted-foreground">
            <T>Server found.</T>
          </p>
        ) : probe.kind === "unreachable" ? (
          <p role="alert" className="text-xs text-destructive">
            <T>Could not reach that server.</T>
          </p>
        ) : null}
      </div>

      {showRelay ? (
        <div className="space-y-1">
          <label htmlFor="riparian-relay-url" className="block text-xs font-medium">
            <T>Relay URL (optional)</T>
          </label>
          <Input
            id="riparian-relay-url"
            type="url"
            spellCheck={false}
            value={relayUrl}
            disabled={saving}
            placeholder={gt`Same as the server`}
            aria-invalid={relayInvalid}
            onChange={(event) => setRelayUrl(event.target.value)}
          />
          {relayInvalid ? (
            <p role="alert" className="text-xs text-destructive">
              <T>Use an HTTPS address, or HTTP on a private network, with no path.</T>
            </p>
          ) : null}
        </div>
      ) : (
        <Button type="button" variant="link" size="xs" onClick={() => setShowRelay(true)}>
          <T>Use a separate relay URL</T>
        </Button>
      )}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {onSkip ? (
          <Button type="button" variant="ghost-muted" size="sm" disabled={saving} onClick={onSkip}>
            <T>Skip for now</T>
          </Button>
        ) : null}
        {onCancel ? (
          <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={normalizedServer === null || saving || probe.kind === "checking"}
          onClick={() => void checkServer()}
        >
          {probe.kind === "checking" ? <T>Checking…</T> : <T>Check server</T>}
        </Button>
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {saving ? <T>Connecting…</T> : <T>Save and connect</T>}
        </Button>
      </div>
    </form>
  );
}
