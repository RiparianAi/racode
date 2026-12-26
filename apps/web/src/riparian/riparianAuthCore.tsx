import type { RiparianAuthPath } from "@t3tools/contracts/ipc";
import { T, useGT } from "gt-react";
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "../hooks/useStableCallback";
import { isRiparianOnPremEdition } from "./edition";
import { RiparianServerForm } from "./RiparianServerForm";
import { resolveRiparianConfig } from "./riparianConfig";

// Riparian sign-in for RA Code On-Prem and the t3code-web container. This module never imports
// @clerk/*: On-Prem builds alias @clerk/react to clerkCompat.onprem.tsx, which uses only this.

const LEGACY_SESSION_STORAGE_KEY = "riparian:session_token";
const SESSION_STORAGE_KEY_PREFIX = "riparian:session_token:";
const RELAY_TOKEN_EXPIRY_BUFFER_MS = 30_000;
const RELAY_TOKEN_DEFAULT_TTL_MS = 5 * 60_000;

export interface RiparianUser {
  readonly id: string;
  readonly email: string;
  readonly name?: string | null;
}

interface ClerkCompatUser {
  readonly id: string;
  readonly primaryEmailAddress: { readonly emailAddress: string };
  readonly fullName: string | null;
}

interface ClerkCompatResources {
  readonly client?: { readonly id?: string | null | undefined } | null | undefined;
  readonly user?: ClerkCompatUser | null | undefined;
}

type ClerkCompatListener = (resources: ClerkCompatResources) => void;

interface ImperativeCustomPage {
  readonly label: string;
  readonly url: string;
  readonly mount?: (element: HTMLDivElement) => void;
  readonly unmount?: () => void;
  readonly mountIcon?: (element: HTMLDivElement) => void;
  readonly unmountIcon?: () => void;
}

interface DeclarativeProfilePage {
  readonly label: string;
  readonly url: string;
  readonly labelIcon?: ReactNode;
  readonly children?: ReactNode;
}

interface OpenUserProfileOptions {
  readonly __experimental_startPath?: string;
  readonly customPages?: ReadonlyArray<ImperativeCustomPage>;
}

/** The Clerk-shaped object `useClerk()` returns while Riparian sign-in is active. */
export interface RiparianClerkFacade {
  readonly status: "loading" | "ready" | "error";
  readonly session: { readonly getToken: () => Promise<string | null> } | null;
  readonly user: ClerkCompatUser | null;
  readonly addListener: (listener: ClerkCompatListener) => () => void;
  readonly openSignIn: () => void;
  readonly openUserProfile: (options?: OpenUserProfileOptions) => void;
  readonly signOut: (options?: { readonly redirectUrl?: string }) => Promise<void>;
}

interface RiparianAuthContextValue {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly user: RiparianUser | null;
  readonly initialized: boolean;
  readonly status: "loading" | "ready" | "error";
  readonly getToken: () => Promise<string | null>;
  readonly signOut: (options?: { readonly redirectUrl?: string }) => Promise<void>;
  readonly openSignIn: () => void;
  readonly openUserProfile: (options?: OpenUserProfileOptions) => void;
  readonly clerk: RiparianClerkFacade;
}

const RiparianAuthContext = createContext<RiparianAuthContextValue | null>(null);

/** The Riparian auth state, or `null` outside a `RiparianAuthProvider`. */
export function useRiparianAuthContext(): RiparianAuthContextValue | null {
  return useContext(RiparianAuthContext);
}

const SIGNED_OUT = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  sessionId: null,
  getToken: async () => null,
  signOut: async () => {},
};

const UNAVAILABLE_CLERK: RiparianClerkFacade = {
  status: "error",
  session: null,
  user: null,
  addListener: () => () => {},
  openSignIn: () => {},
  openUserProfile: () => {},
  signOut: async () => {},
};

/** `useAuth()` for Riparian sign-in: signed out when no provider is mounted. */
export function useRiparianClerkAuth(_params?: unknown) {
  const ctx = useContext(RiparianAuthContext);
  return ctx === null ? SIGNED_OUT : riparianAuthState(ctx);
}

/** `useClerk()` for Riparian sign-in: an unavailable client when no provider is mounted. */
export function useRiparianClerk(): RiparianClerkFacade {
  return useContext(RiparianAuthContext)?.clerk ?? UNAVAILABLE_CLERK;
}

/** `useAuth()`'s Clerk-shaped result for Riparian sign-in. */
function riparianAuthState(ctx: RiparianAuthContextValue) {
  return {
    isLoaded: ctx.isLoaded,
    isSignedIn: ctx.isSignedIn,
    userId: ctx.userId,
    sessionId: ctx.isLoaded ? (ctx.user ? "riparian-session" : null) : undefined,
    getToken: ctx.getToken,
    signOut: ctx.signOut,
  };
}

function originOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl || (typeof window === "undefined" ? "" : window.location.origin)).origin;
  } catch {
    return null;
  }
}

/** Session tokens are kept per server origin, so one server's token never reaches another. */
export function riparianSessionStorageKey(baseUrl: string): string | null {
  const origin = originOf(baseUrl);
  return origin === null || origin === "null" ? null : `${SESSION_STORAGE_KEY_PREFIX}${origin}`;
}

function readStoredSessionToken(baseUrl: string): string | null {
  const key = riparianSessionStorageKey(baseUrl);
  if (typeof window === "undefined" || key === null) return null;
  try {
    return window.localStorage?.getItem(key)?.trim() || null;
  } catch {
    return null;
  }
}

function writeStoredSessionToken(baseUrl: string, token: string | null): void {
  const key = riparianSessionStorageKey(baseUrl);
  if (typeof window === "undefined" || key === null) return;
  try {
    if (token) {
      window.localStorage?.setItem(key, token);
    } else {
      window.localStorage?.removeItem(key);
    }
  } catch {
    // Ignore storage write errors (e.g. private browsing quota).
  }
}

function removeLegacySessionToken(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.removeItem(LEGACY_SESSION_STORAGE_KEY);
  } catch {
    // Storage may be unavailable; nothing to clean up then.
  }
}

interface RiparianAuthReply {
  readonly status: number;
  readonly data: Record<string, unknown> | null;
}

function parseJsonObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Sends a Riparian auth request. The On-Prem desktop app sends it from its main process to the
 * configured server, so the server needs no CORS rule for the app's own scheme.
 */
async function sendAuthRequest(input: {
  readonly baseUrl: string;
  readonly path: RiparianAuthPath;
  readonly method: "GET" | "POST";
  readonly body?: string;
  readonly withSession?: boolean;
}): Promise<RiparianAuthReply> {
  const sessionToken = input.withSession === false ? null : readStoredSessionToken(input.baseUrl);
  const desktopRequest =
    typeof window !== "undefined" && isRiparianOnPremEdition()
      ? window.desktopBridge?.riparianAuthRequest
      : undefined;
  if (desktopRequest) {
    const reply = await desktopRequest({
      path: input.path,
      method: input.method,
      serverUrl: input.baseUrl,
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(sessionToken === null ? {} : { sessionToken }),
    });
    return { status: reply.status, data: parseJsonObject(reply.body) };
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (input.body !== undefined) headers["Content-Type"] = "application/json";
  if (sessionToken !== null) headers.Authorization = `Bearer ${sessionToken}`;
  const response = await fetch(`${input.baseUrl}${input.path}`, {
    method: input.method,
    credentials: "include",
    headers,
    ...(input.body === undefined ? {} : { body: input.body }),
  });
  return { status: response.status, data: parseJsonObject(await response.text()) };
}

function toClerkUser(user: RiparianUser): ClerkCompatUser {
  return {
    id: user.id,
    primaryEmailAddress: { emailAddress: user.email },
    fullName: user.name ?? null,
  };
}

function parseUserFromPayload(data: Record<string, unknown>): RiparianUser | null {
  const nested = data.user;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const record = nested as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const email = typeof record.email === "string" ? record.email.trim() : "";
    if (id) {
      return {
        id,
        email,
        name: typeof record.name === "string" ? record.name : null,
      };
    }
  }
  if (data.authenticated === true && typeof data.user_id === "string" && data.user_id.trim()) {
    return {
      id: data.user_id.trim(),
      email: typeof data.email === "string" ? data.email.trim() : "",
      name: typeof data.name === "string" ? data.name : null,
    };
  }
  return null;
}

function parseSessionTokenFromPayload(data: Record<string, unknown>): string | null {
  for (const key of ["token", "session_token", "access_token"] as const) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function decodeJwtExpiryMs(jwt: string): number | null {
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

function parseExpiryMs(value: unknown, token: string): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return decodeJwtExpiryMs(token) ?? Date.now() + RELAY_TOKEN_DEFAULT_TTL_MS;
}

/** The server's own error text, which stays as the server wrote it. */
function serverErrorMessage(data: Record<string, unknown> | null): string | null {
  for (const key of ["error", "message", "detail"] as const) {
    const value = data?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

interface RiparianAuthSnapshot {
  readonly isLoaded: boolean;
  readonly loadFailed: boolean;
  readonly initialized: boolean;
  readonly user: RiparianUser | null;
}

/**
 * One page's Riparian sign-in: status, the session token for its server, and the cached relay
 * token. Kept outside React so Clerk-style listeners and token requests see one live state.
 */
class RiparianAuthSession {
  private snapshot: RiparianAuthSnapshot;
  private readonly reactListeners = new Set<() => void>();
  private readonly clerkListeners = new Set<ClerkCompatListener>();
  private relayToken: { readonly token: string; readonly expiresAtMs: number } | null = null;
  private relayTokenInFlight: Promise<string | null> | null = null;

  readonly baseUrl: string;
  readonly unconfigured: boolean;

  constructor(baseUrl: string, unconfigured: boolean) {
    this.baseUrl = baseUrl;
    this.unconfigured = unconfigured;
    this.snapshot = { isLoaded: unconfigured, loadFailed: false, initialized: true, user: null };
  }

  readonly subscribe = (listener: () => void) => {
    this.reactListeners.add(listener);
    return () => {
      this.reactListeners.delete(listener);
    };
  };

  readonly getSnapshot = () => this.snapshot;

  private resources(): ClerkCompatResources {
    const { isLoaded, loadFailed, user } = this.snapshot;
    return isLoaded
      ? {
          client: loadFailed ? null : { id: "riparian-client" },
          user: user ? toClerkUser(user) : null,
        }
      : { client: undefined, user: undefined };
  }

  private update(next: Partial<RiparianAuthSnapshot>) {
    this.snapshot = { ...this.snapshot, ...next };
    if (!this.snapshot.user) this.relayToken = null;
    const resources = this.resources();
    for (const listener of this.clerkListeners) listener(resources);
    for (const listener of this.reactListeners) listener();
  }

  readonly start = () => {
    removeLegacySessionToken();
    if (this.unconfigured) {
      this.update({ isLoaded: true });
      return;
    }
    void this.refreshStatus();
  };

  async refreshStatus(): Promise<void> {
    try {
      const reply = await sendAuthRequest({
        baseUrl: this.baseUrl,
        path: "/api/v1/auth/status",
        method: "GET",
      });
      if (reply.status === 401) {
        writeStoredSessionToken(this.baseUrl, null);
        this.update({ isLoaded: true, loadFailed: false, initialized: true, user: null });
        return;
      }
      if (reply.status < 200 || reply.status >= 300 || reply.data === null) {
        throw new Error(`Auth status returned HTTP ${reply.status}`);
      }
      const data = reply.data;
      const initialized =
        typeof data.initialized === "boolean"
          ? data.initialized
          : typeof data.setup_required === "boolean"
            ? !data.setup_required
            : true;
      const user = data.authenticated === false ? null : parseUserFromPayload(data);
      this.update({ isLoaded: true, loadFailed: false, initialized, user });
    } catch {
      this.update({ isLoaded: true, loadFailed: true, user: null });
    }
  }

  private clear() {
    writeStoredSessionToken(this.baseUrl, null);
    this.relayToken = null;
    this.relayTokenInFlight = null;
    this.update({ isLoaded: true, loadFailed: false, user: null });
  }

  readonly getToken = async (): Promise<string | null> => {
    if (!this.snapshot.user) return null;
    if (
      this.relayToken &&
      this.relayToken.expiresAtMs - Date.now() > RELAY_TOKEN_EXPIRY_BUFFER_MS
    ) {
      return this.relayToken.token;
    }
    this.relayTokenInFlight ??= this.fetchRelayToken().finally(() => {
      this.relayTokenInFlight = null;
    });
    return this.relayTokenInFlight;
  };

  private async fetchRelayToken(): Promise<string | null> {
    try {
      const reply = await sendAuthRequest({
        baseUrl: this.baseUrl,
        path: "/api/v1/auth/relay-token",
        method: "GET",
      });
      if (reply.status === 401) {
        this.clear();
        return null;
      }
      if (reply.status < 200 || reply.status >= 300 || reply.data === null) return null;
      const token =
        typeof reply.data.token === "string" && reply.data.token.trim()
          ? reply.data.token.trim()
          : null;
      if (!token) return null;
      const expiresAtMs = parseExpiryMs(reply.data.expires_at ?? reply.data.expiresAt, token);
      this.relayToken = { token, expiresAtMs };
      return token;
    } catch {
      return null;
    }
  }

  readonly signOut = async (options?: { readonly redirectUrl?: string }): Promise<void> => {
    if (!this.unconfigured) {
      try {
        await sendAuthRequest({
          baseUrl: this.baseUrl,
          path: "/api/v1/auth/logout",
          method: "POST",
        });
      } catch {
        // Proceed with local sign-out even if server logout fails.
      }
    }
    this.clear();
    if (options?.redirectUrl && typeof window !== "undefined") {
      window.location.assign(options.redirectUrl);
    }
  };

  /** Takes a login or setup reply: stores its session token for this server and its user. */
  readonly authenticate = async (data: Record<string, unknown>): Promise<void> => {
    const sessionToken = parseSessionTokenFromPayload(data);
    if (sessionToken) writeStoredSessionToken(this.baseUrl, sessionToken);
    this.relayToken = null;
    this.relayTokenInFlight = null;
    const user = parseUserFromPayload(data);
    if (user) {
      this.update({ isLoaded: true, loadFailed: false, initialized: true, user });
      return;
    }
    await this.refreshStatus();
  };

  /** Clerk's `useClerk()` shape, which ManagedRelayAuthProvider attaches to once. */
  clerkFacade(actions: {
    readonly openSignIn: () => void;
    readonly openUserProfile: (options?: OpenUserProfileOptions) => void;
  }): RiparianClerkFacade {
    const session = { getToken: () => this.getToken() };
    const auth = this;
    return {
      get status() {
        if (!auth.snapshot.isLoaded) return "loading";
        return auth.snapshot.loadFailed ? "error" : "ready";
      },
      get session() {
        return auth.snapshot.user ? session : null;
      },
      get user() {
        return auth.snapshot.user ? toClerkUser(auth.snapshot.user) : null;
      },
      addListener(listener: ClerkCompatListener) {
        auth.clerkListeners.add(listener);
        if (auth.snapshot.isLoaded) listener(auth.resources());
        return () => {
          auth.clerkListeners.delete(listener);
        };
      },
      openSignIn: actions.openSignIn,
      openUserProfile: actions.openUserProfile,
      signOut: (options?: { readonly redirectUrl?: string }) => auth.signOut(options),
    };
  }
}

export function RiparianAuthProvider({ children }: { readonly children: ReactNode }) {
  const [session] = useState(() => {
    const { authBaseUrl } = resolveRiparianConfig();
    // On-Prem with no server set up makes no request; signing in first asks for the server.
    return new RiparianAuthSession(authBaseUrl, authBaseUrl === "" && isRiparianOnPremEdition());
  });
  const { isLoaded, loadFailed, initialized, user } = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const [signInOpen, setSignInOpen] = useState(false);
  const [profileModal, setProfileModal] = useState<{
    readonly open: boolean;
    readonly startPath?: string;
    readonly customPages?: ReadonlyArray<ImperativeCustomPage>;
  }>({ open: false });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches initial Riparian auth status on provider mount
  useEffect(session.start, [session]);

  const openSignIn = useStableCallback(() => {
    setSignInOpen(true);
  });

  const openUserProfile = useStableCallback((options?: OpenUserProfileOptions) => {
    setProfileModal({
      open: true,
      ...(options?.__experimental_startPath ? { startPath: options.__experimental_startPath } : {}),
      ...(options?.customPages ? { customPages: options.customPages } : {}),
    });
  });

  const [clerk] = useState(() => session.clerkFacade({ openSignIn, openUserProfile }));

  const contextValue: RiparianAuthContextValue = {
    isLoaded,
    isSignedIn: isLoaded ? user !== null : undefined,
    userId: isLoaded ? (user?.id ?? null) : undefined,
    user,
    initialized,
    status: !isLoaded ? "loading" : loadFailed ? "error" : "ready",
    getToken: session.getToken,
    signOut: session.signOut,
    openSignIn,
    openUserProfile,
    clerk,
  };

  return (
    <RiparianAuthContext.Provider value={contextValue}>
      {children}
      {signInOpen ? (
        session.unconfigured ? (
          <RiparianServerPromptModal onClose={() => setSignInOpen(false)} />
        ) : (
          <RiparianSignInModal
            authBaseUrl={session.baseUrl}
            initialized={initialized}
            onClose={() => setSignInOpen(false)}
            onAuthenticated={async (data) => {
              await session.authenticate(data);
              setSignInOpen(false);
            }}
          />
        )
      ) : null}
      {profileModal.open && user ? (
        <RiparianProfileModal
          user={user}
          startPath={profileModal.startPath}
          imperativePages={profileModal.customPages}
          onClose={() => setProfileModal({ open: false })}
          onSignOut={() => {
            setProfileModal({ open: false });
            void session.signOut();
          }}
        />
      ) : null}
    </RiparianAuthContext.Provider>
  );
}

type CredentialsResult =
  | { readonly kind: "ok"; readonly data: Record<string, unknown> }
  | { readonly kind: "rejected"; readonly serverMessage: string | null }
  | { readonly kind: "unreachable" };

async function submitCredentials(input: {
  readonly baseUrl: string;
  readonly initialized: boolean;
  readonly email: string;
  readonly password: string;
}): Promise<CredentialsResult> {
  try {
    const reply = await sendAuthRequest({
      baseUrl: input.baseUrl,
      path: input.initialized ? "/api/v1/auth/login" : "/api/v1/auth/setup",
      method: "POST",
      body: JSON.stringify({ email: input.email, password: input.password }),
      withSession: false,
    });
    return reply.status >= 200 && reply.status < 300 && reply.data !== null
      ? { kind: "ok", data: reply.data }
      : { kind: "rejected", serverMessage: serverErrorMessage(reply.data) };
  } catch {
    return { kind: "unreachable" };
  }
}

function useEscapeToClose(onClose: () => void, disabled = false) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Escape key to dismiss modal
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !disabled) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [disabled, onClose]);
}

function ModalBackdrop({
  onClose,
  disabled = false,
  children,
}: {
  readonly onClose: () => void;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !disabled) onClose();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

/** Shown when sign-in is asked for before an On-Prem server is set up. */
function RiparianServerPromptModal({ onClose }: { readonly onClose: () => void }) {
  useEscapeToClose(onClose);
  const canSave = typeof window !== "undefined" && !!window.desktopBridge?.setRiparianServerConfig;
  return (
    <ModalBackdrop onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="riparian-server-dialog-title"
        className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-foreground shadow-xl"
      >
        <h2 id="riparian-server-dialog-title" className="mb-1 text-lg font-semibold">
          <T>Set up your Riparian server</T>
        </h2>
        <p className="mb-4 text-sm text-muted-foreground">
          <T>Enter your Riparian server's address to sign in. RA Code restarts to connect.</T>
        </p>
        {canSave ? (
          <RiparianServerForm onCancel={onClose} />
        ) : (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent"
            >
              <T>Close</T>
            </button>
          </div>
        )}
      </div>
    </ModalBackdrop>
  );
}

function RiparianSignInModal({
  authBaseUrl,
  initialized,
  onClose,
  onAuthenticated,
}: {
  readonly authBaseUrl: string;
  readonly initialized: boolean;
  readonly onClose: () => void;
  readonly onAuthenticated: (data: Record<string, unknown>) => Promise<void>;
}) {
  const gt = useGT();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEscapeToClose(onClose, submitting);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setError(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError(gt`Email and password are required.`);
      return;
    }
    if (!initialized && password !== confirmPassword) {
      setError(gt`Passwords do not match.`);
      return;
    }

    setSubmitting(true);
    const result = await submitCredentials({
      baseUrl: authBaseUrl,
      initialized,
      email: trimmedEmail,
      password,
    });
    if (result.kind === "ok") {
      await onAuthenticated(result.data);
    } else if (result.kind === "rejected") {
      setError(
        result.serverMessage ??
          (initialized ? gt`Invalid email or password.` : gt`Could not create admin account.`),
      );
    } else {
      setError(gt`Could not reach the Riparian authentication server.`);
    }
    setSubmitting(false);
  };

  const inputClassName =
    "w-full rounded-lg border border-border bg-secondary px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring focus:ring-inset";

  return (
    <ModalBackdrop onClose={onClose} disabled={submitting}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="riparian-auth-dialog-title"
        className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 text-foreground shadow-xl"
      >
        <div className="mb-4">
          <h2 id="riparian-auth-dialog-title" className="text-lg font-semibold">
            {initialized ? <T>Sign in</T> : <T>Create admin account</T>}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {initialized ? (
              <T>Sign in with your RiparianAi account to connect your RA Code environments.</T>
            ) : (
              <T>Set up the initial administrator account for this RiparianAi Code instance.</T>
            )}
          </p>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="riparian-auth-email" className="block text-xs font-medium">
              <T>Email</T>
            </label>
            <input
              id="riparian-auth-email"
              type="email"
              autoComplete="email"
              autoFocus
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              disabled={submitting}
              className={inputClassName}
              placeholder="admin@company.local"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="riparian-auth-password" className="block text-xs font-medium">
              <T>Password</T>
            </label>
            <input
              id="riparian-auth-password"
              type="password"
              autoComplete={initialized ? "current-password" : "new-password"}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={submitting}
              className={inputClassName}
            />
          </div>

          {!initialized ? (
            <div className="space-y-1">
              <label htmlFor="riparian-auth-confirm" className="block text-xs font-medium">
                <T>Confirm password</T>
              </label>
              <input
                id="riparian-auth-confirm"
                type="password"
                autoComplete="new-password"
                required
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                disabled={submitting}
                className={inputClassName}
              />
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent disabled:opacity-50"
            >
              <T>Cancel</T>
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {submitting ? (
                initialized ? (
                  <T>Signing in…</T>
                ) : (
                  <T>Creating…</T>
                )
              ) : initialized ? (
                <T>Sign in</T>
              ) : (
                <T>Create account</T>
              )}
            </button>
          </div>
        </form>
      </div>
    </ModalBackdrop>
  );
}

function ImperativeMountHost({
  mount,
  unmount,
}: {
  readonly mount?: ((element: HTMLDivElement) => void) | undefined;
  readonly unmount?: (() => void) | undefined;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts Clerk-style custom profile page portal target
  useEffect(() => {
    const element = ref.current;
    if (!element || !mount) return;
    mount(element);
    return () => {
      unmount?.();
    };
  }, [mount, unmount]);
  return <div ref={ref} />;
}

function RiparianProfileModal({
  user,
  startPath,
  declarativePages,
  imperativePages,
  onClose,
  onSignOut,
}: {
  readonly user: RiparianUser;
  readonly startPath?: string | undefined;
  readonly declarativePages?: ReadonlyArray<DeclarativeProfilePage> | undefined;
  readonly imperativePages?: ReadonlyArray<ImperativeCustomPage> | undefined;
  readonly onClose: () => void;
  readonly onSignOut: () => void;
}) {
  const gt = useGT();
  const normalizedStart = startPath?.replace(/^\/+/u, "") ?? "";
  const pages = (() => {
    const list: Array<{
      readonly url: string;
      readonly label: string;
      readonly icon?: ReactNode;
      readonly content?: ReactNode;
      readonly imperative?: ImperativeCustomPage;
    }> = [];
    for (const page of declarativePages ?? []) {
      list.push({
        url: page.url,
        label: page.label,
        icon: page.labelIcon,
        content: page.children,
      });
    }
    for (const page of imperativePages ?? []) {
      list.push({
        url: page.url,
        label: page.label,
        imperative: page,
      });
    }
    return list;
  })();

  const [activeTab, setActiveTab] = useState<string>(() => {
    if (normalizedStart && pages.some((page) => page.url === normalizedStart)) {
      return normalizedStart;
    }
    return pages[0]?.url ?? "__account__";
  });

  useEscapeToClose(onClose);

  const activePage = pages.find((page) => page.url === activeTab) ?? null;
  const accountLabel = gt`Account`;

  return (
    <ModalBackdrop onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={gt`Account settings`}
        className="flex max-h-[80vh] w-full max-w-2xl overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-xl"
      >
        <aside className="flex w-48 shrink-0 flex-col border-r border-border bg-secondary/40 p-3">
          <div className="mb-3 px-2">
            <p className="truncate text-xs font-medium">{user.name || user.email || user.id}</p>
            {user.email ? (
              <p className="truncate text-2xs text-muted-foreground">{user.email}</p>
            ) : null}
          </div>
          <nav className="flex flex-1 flex-col gap-1">
            <button
              type="button"
              onClick={() => setActiveTab("__account__")}
              className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium ${
                activeTab === "__account__"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
            >
              {accountLabel}
            </button>
            {pages.map((page) => (
              <button
                key={page.url}
                type="button"
                onClick={() => setActiveTab(page.url)}
                className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium ${
                  activeTab === page.url
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                }`}
              >
                {page.icon ??
                  (page.imperative?.mountIcon ? (
                    <ImperativeMountHost
                      mount={page.imperative.mountIcon}
                      unmount={page.imperative.unmountIcon}
                    />
                  ) : null)}
                <span className="truncate">{page.label}</span>
              </button>
            ))}
          </nav>
          <button
            type="button"
            onClick={onSignOut}
            className="mt-3 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <T>Sign out</T>
          </button>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-border px-5 py-3">
            <h2 className="text-sm font-semibold">{activePage?.label ?? accountLabel}</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={gt`Close`}
              className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <T>Close</T>
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {activePage ? (
              activePage.imperative ? (
                <ImperativeMountHost
                  key={activePage.url}
                  mount={activePage.imperative.mount}
                  unmount={activePage.imperative.unmount}
                />
              ) : (
                activePage.content
              )
            ) : (
              <div className="space-y-3 text-sm">
                <div>
                  <p className="text-xs text-muted-foreground">
                    <T>Email</T>
                  </p>
                  <p className="font-medium">{user.email || <T>No email</T>}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">
                    <T>Account ID</T>
                  </p>
                  <p className="font-mono text-xs text-muted-foreground">{user.id}</p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
}

function extractDeclarativeProfilePages(
  children: ReactNode,
): ReadonlyArray<DeclarativeProfilePage> {
  const pages: DeclarativeProfilePage[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const props = child.props as Partial<DeclarativeProfilePage> | null;
    if (props && typeof props.label === "string" && typeof props.url === "string") {
      pages.push({
        label: props.label,
        url: props.url,
        labelIcon: props.labelIcon,
        children: props.children,
      });
    }
  });
  return pages;
}

function RiparianUserButtonComponent({ children }: { readonly children?: ReactNode }) {
  const ctx = useContext(RiparianAuthContext);
  const gt = useGT();
  const [menuOpen, setMenuOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses popover on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  if (!ctx || !ctx.user) return null;

  const user = ctx.user;
  const initial = (user.name || user.email || user.id).slice(0, 1).toUpperCase();
  const declarativePages = extractDeclarativeProfilePages(children);

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        aria-label={user.email || gt`Account menu`}
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
        className="mb-1 flex size-7 items-center justify-center rounded-lg bg-primary text-xs font-semibold text-primary-foreground hover:opacity-90"
      >
        {initial}
      </button>

      {menuOpen ? (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-50 mb-2 w-56 rounded-xl border border-border bg-card p-1.5 text-foreground shadow-lg"
        >
          <div className="border-b border-border px-2.5 py-2">
            <p className="truncate text-xs font-medium">{user.name || user.email || user.id}</p>
            {user.email ? (
              <p className="truncate text-2xs text-muted-foreground">{user.email}</p>
            ) : null}
          </div>
          <div className="mt-1 space-y-0.5">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                setProfileOpen(true);
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            >
              <T>Manage account</T>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void ctx.signOut();
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-accent"
            >
              <T>Sign out</T>
            </button>
          </div>
        </div>
      ) : null}

      {profileOpen ? (
        <RiparianProfileModal
          user={user}
          declarativePages={declarativePages}
          onClose={() => setProfileOpen(false)}
          onSignOut={() => {
            setProfileOpen(false);
            void ctx.signOut();
          }}
        />
      ) : null}
    </div>
  );
}

/** Declares a page in the account dialog; `RiparianUserButton` reads its props. */
function RiparianUserProfilePage(_props: DeclarativeProfilePage) {
  return null;
}

/** Clerk's `UserButton`, with `UserButton.UserProfilePage`, for Riparian sign-in. */
export const RiparianUserButton = Object.assign(RiparianUserButtonComponent, {
  UserProfilePage: RiparianUserProfilePage,
});
