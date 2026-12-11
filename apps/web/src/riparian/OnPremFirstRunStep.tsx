import { T, useGT, Var } from "gt-react";
import { useState, type ReactNode } from "react";

import { Button, InlineButton } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useRiparianAuthContext } from "./riparianAuthCore";
import { RiparianServerForm } from "./RiparianServerForm";

/**
 * RA Code On-Prem's first desktop step: set up the Riparian server, then sign in to it. Skip
 * leaves both for later; Settings and the sign-in button can set up the server at any time.
 */
export function OnPremFirstRunStep({
  onSkip,
  children,
}: {
  readonly onSkip: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const auth = useRiparianAuthContext();
  const [{ serverUrl, relayUrl }] = useState(
    () => window.desktopBridge?.getRiparianServerConfig?.() ?? { serverUrl: null, relayUrl: null },
  );
  const [changingServer, setChangingServer] = useState(false);
  if (auth?.isSignedIn) return children;
  const askForServer = serverUrl === null || changingServer;

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron />
        <div className="flex min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-5 pt-3 pb-10">
          <div className="m-auto w-full max-w-98">
            <h1 className="text-3xl font-semibold tracking-tight text-foreground">
              <T>Welcome to RA Code On-Prem</T>
            </h1>
            {askForServer ? (
              <>
                <p className="mt-2.5 mb-6 text-sm text-muted-foreground">
                  <T>Enter your Riparian server's address. RA Code restarts to connect to it.</T>
                </p>
                <RiparianServerForm
                  initialServerUrl={serverUrl ?? ""}
                  initialRelayUrl={relayUrl ?? ""}
                  {...(serverUrl === null
                    ? { onSkip }
                    : { onCancel: () => setChangingServer(false) })}
                />
              </>
            ) : (
              <>
                <p className="mt-2.5 text-sm text-muted-foreground">
                  <T>
                    Sign in to{" "}
                    <span className="font-medium text-foreground">
                      <Var>{serverUrl}</Var>
                    </span>{" "}
                    to connect your environments.
                  </T>
                </p>
                <div className="mt-6 grid gap-2">
                  <Button size="lg" disabled={!auth?.isLoaded} onClick={() => auth?.openSignIn()}>
                    <T>Sign in</T>
                  </Button>
                  <Button variant="outline" size="lg" onClick={() => setChangingServer(true)}>
                    <T>Change server</T>
                  </Button>
                </div>
                <div className="mt-2 flex justify-center text-sm">
                  <InlineButton tone="muted" onClick={onSkip}>
                    <span className="flex min-h-11 items-center px-3 underline decoration-current/50 underline-offset-2">
                      {gt`Skip for now`}
                    </span>
                  </InlineButton>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
