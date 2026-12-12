import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { SettingsRow } from "../components/settings/settingsLayout";
import { isRiparianOnPremEdition } from "./edition";
import { RiparianServerForm } from "./RiparianServerForm";

/** RA Code On-Prem's Riparian server in Settings: see it, change it, or clear it. */
export function RiparianServerSettingsRow() {
  const gt = useGT();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const [config] = useState(() => bridge?.getRiparianServerConfig?.() ?? null);
  const [editing, setEditing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!isRiparianOnPremEdition() || !bridge?.setRiparianServerConfig) return null;
  const setConfig = bridge.setRiparianServerConfig;
  const serverUrl = config?.serverUrl ?? null;
  const relayUrl = config?.relayUrl ?? null;

  const clear = async () => {
    setClearing(true);
    setError(null);
    try {
      await setConfig({ serverUrl: null, relayUrl: null });
    } catch {
      setError(gt`Could not clear the server.`);
      setClearing(false);
    }
  };

  return (
    <SettingsRow
      title={gt`Riparian server`}
      description={
        serverUrl === null
          ? gt`Not set up. Set your Riparian server to sign in and connect.`
          : relayUrl !== null && relayUrl !== serverUrl
            ? gt`${{ serverUrl }}, relay ${{ relayUrl }}. Changing it restarts the app.`
            : gt`${{ serverUrl }}. Changing it restarts the app.`
      }
      control={
        editing ? null : (
          <div className="flex gap-2">
            {serverUrl !== null ? (
              <Button variant="outline" size="xs" disabled={clearing} onClick={() => void clear()}>
                <T>Clear</T>
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="xs"
              disabled={clearing}
              onClick={() => setEditing(true)}
            >
              {serverUrl === null ? <T>Set up</T> : <T>Change</T>}
            </Button>
          </div>
        )
      }
    >
      {editing ? (
        <div className="pt-3">
          <RiparianServerForm
            initialServerUrl={serverUrl ?? ""}
            initialRelayUrl={relayUrl ?? ""}
            onCancel={() => setEditing(false)}
          />
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </SettingsRow>
  );
}
