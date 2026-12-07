/// <reference lib="dom" />
// Login screen owns auth state and the stored-token lifecycle.
// On success persists the token and hands it to onToken.

import type { Ref } from "@utils/jsx";
import { reactiveState } from "./utils.ts";
import { currentHash, hashWithoutToken, readWebuiHash } from "./session-route.ts";

const TOKEN_STORAGE_KEY = "hotdog-webui-token";

const busyAtom = reactiveState<boolean>(false);
const errorAtom = reactiveState<string | null>(null);

/** Atoms the app's render effect must subscribe to. */
export const loginAtoms = [busyAtom, errorAtom];

let inputEl: HTMLInputElement | null = null;
// Stable ref identity: an inline closure would be new every render, making
// patch() detach (null) and re-attach the ref each time.
const inputRef: Ref = (el) => {
  inputEl = el as unknown as HTMLInputElement | null;
};

export function focusLoginInput(): void {
  inputEl?.focus();
}

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function clearStoredToken(): void {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
}

/** The desktop launcher opens the app at `/#tok=<session token>`; parse it
 *  out of a location hash (pure part, testable without a live location). The
 *  session route lives in the SAME fragment, so the split is session-route's:
 *  a route riding behind the token never becomes part of its value. */
export function parseHandoffHash(hash: string): string | null {
  return readWebuiHash(hash).token;
}

/**
 * Desktop handoff, consumed once at boot: the fragment never reaches the
 * server (browsers keep it out of requests and logs), so it is the one
 * URL-borne way to hand the window a token. Scrub the TOKEN from history so
 * it stops existing in the address bar and (in app-mode browsers) the
 * profile's history entry, keep any session route riding beside it (a deep
 * link is not a secret), persist the token like a login submit so an in-app
 * reload survives, and return it for the boot path to verify. A storage throw
 * downgrades to memory-only for this boot; the token itself stays usable
 * either way.
 */
export function consumeHandoffToken(): string | null {
  const hash = currentHash();
  const tok = parseHandoffHash(hash);
  if (!tok) return null;
  try {
    // The scrub spends the TOKEN and keeps the rest of the fragment: a deep
    // link riding beside it must survive the handoff (app.tsx re-stamps it
    // when it navigates).
    history.replaceState(null, "", location.pathname + location.search + hashWithoutToken(hash));
    localStorage.setItem(TOKEN_STORAGE_KEY, tok);
  } catch {
    // localStorage can throw (quota, blocked storage); in-memory token stands.
  }
  return tok;
}

interface LoginProps {
  hidden: boolean;
  onToken: (token: string) => void;
}

export function LoginScreen({ hidden, onToken }: LoginProps) {
  async function submit(): Promise<void> {
    const apiKey = (inputEl?.value ?? "").trim();
    if (!apiKey || busyAtom()) return;

    busyAtom(true);
    errorAtom(null);
    try {
      const res = await fetch("/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey }),
      });
      if (!res.ok) {
        let msg = "Login failed";
        try {
          const err = (await res.json()) as { error?: string };
          msg = err.error || `Status ${res.status}`;
        } catch {
          // keep default error message
        }
        errorAtom(msg);
        return;
      }
      const data = (await res.json()) as { token: string };
      localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
      onToken(data.token);
    } catch (err) {
      errorAtom(`Connection error: ${(err as Error).message}`);
    } finally {
      busyAtom(false);
      inputEl?.focus();
    }
  }

  return (
    <div id="login-screen" className={`screen${hidden ? " hidden" : ""}`}>
      <div className="login-container">
        <h1>hotdog</h1>
        <p className="subtitle">AI Agent Harness</p>
        <form
          id="login-form"
          className="login-form"
          onSubmit={(e: Event) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            type="password"
            id="api-key-input"
            placeholder="Enter API key"
            autocomplete="off"
            disabled={busyAtom()}
            ref={inputRef}
          />
          <button type="submit" disabled={busyAtom()}>
            {busyAtom() ? "Signing in..." : "Sign In"}
          </button>
        </form>
        {errorAtom() ? <p className="error-message">{errorAtom()}</p> : null}
      </div>
    </div>
  );
}
