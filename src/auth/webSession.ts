import { randomBytes } from "node:crypto";
import { type AccountInfo, CryptoProvider, InteractionRequiredAuthError, PublicClientApplication } from "@azure/msal-node";
import { DELEGATED_SCOPES, WRITE_SCOPES } from "../config.js";
import { createMsalCachePlugin } from "./tokenCache.js";
import { type Role, effectiveRole } from "./roles.js";
import { widsOfAccessToken } from "./claims.js";

/**
 * Identifies who's looking at a `ui` instance. `id` is the Entra object ID
 * (`AccountInfo.localAccountId`, mapped from the `oid` claim) — immutable
 * and unique per user per tenant, and the only field ownership/authorization
 * checks (e.g. "did this person stage this change") should ever
 * compare against. `name` is a *display* value only — Entra display names
 * are neither unique (two people can share one) nor stable (renaming a
 * user doesn't change their `id`) — never use it for anything but showing
 * text to a human. `role` is resolved from the sign-in's Entra directory
 * roles (the `wids` claim): "admin" for an Intune or Global Administrator,
 * "member" for anyone else — see src/auth/roles.ts.
 */
export interface ViewerIdentity {
  id: string;
  name: string;
  email: string;
  role: Role;
  /**
   * The policies this viewer's own Intune role lets them see, by id —
   * filled in per request by the server where it checks (see
   * scan/visibility.ts). Absent means unrestricted: the one-person local
   * mode, or a server started without the check.
   */
  visiblePolicies?: ReadonlyMap<string, string>;
  /** Why the check couldn't be made, when it couldn't — the viewer then sees nothing rather than everything. */
  visibilityError?: string;
}

/**
 * Pure account-to-identity mapping — exported (rather than kept as a
 * closure-local helper) specifically so it's directly unit-testable
 * without a real MSAL sign-in: see test/auth/webSession.test.ts, which
 * pins `id` coming from `localAccountId`, not `name`.
 */
export function identityFromAccount(account: AccountInfo, accessToken?: string): ViewerIdentity {
  return {
    id: account.localAccountId,
    name: account.name ?? account.username,
    email: account.username,
    role: effectiveRole(account.idTokenClaims?.wids, widsOfAccessToken(accessToken)),
  };
}

interface Session {
  identity: ViewerIdentity;
  account: AccountInfo;
}

/**
 * The sessions a server holds, by the id in each browser's cookie. A
 * session ends when it is ended (sign-out, or Entra no longer honouring
 * the sign-in) and when it is as old as its cookie is allowed to get — the
 * browser has dropped the cookie by then, and an id that still worked
 * would only be of use to someone who had copied it. Old ones are cleared
 * out whenever a new one starts, so the map doesn't grow for as long as
 * the server runs.
 */
export function createSessionStore<S>(maxAgeMs: number, now: () => number = Date.now) {
  const sessions = new Map<string, { value: S; startedAt: number }>();
  const expired = (startedAt: number) => now() - startedAt >= maxAgeMs;
  return {
    start(id: string, value: S): void {
      for (const [other, held] of sessions) if (expired(held.startedAt)) sessions.delete(other);
      sessions.set(id, { value, startedAt: now() });
    },
    get(id: string | undefined): S | undefined {
      const held = id ? sessions.get(id) : undefined;
      if (!held) return undefined;
      if (expired(held.startedAt)) {
        sessions.delete(id!);
        return undefined;
      }
      return held.value;
    },
    end(id: string | undefined): void {
      if (id) sessions.delete(id);
    },
    get size(): number {
      return sessions.size;
    },
  };
}

/**
 * Whether a failed silent token request means the sign-in itself is over
 * — the account disabled or deleted, its sessions revoked, the refresh
 * token expired, a Conditional Access rule now wanting more — as opposed
 * to Entra not being reachable just now. Entra says the first as "the
 * person has to sign in again", which MSAL raises as this error.
 */
export function signInEnded(error: unknown): boolean {
  return error instanceof InteractionRequiredAuthError;
}

interface PendingLogin {
  codeVerifier: string;
  createdAt: number;
  /** Where in the app the sign-in started — a shared link — to go back to once it's done. */
  returnTo?: string;
}

const SESSION_COOKIE = "intuneatlas_session";
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export interface WebSessionManager {
  /** Builds the Entra /authorize redirect URL and remembers the PKCE verifier (and where to go back to) under a fresh state. */
  loginRedirectUrl(redirectUri: string, returnTo?: string): Promise<string>;
  /** Exchanges the callback's code for tokens and starts a session. Throws if state is missing/expired. */
  completeLogin(params: { code: string; state: string; redirectUri: string }): Promise<{ sessionId: string; identity: ViewerIdentity; returnTo?: string }>;
  /**
   * Tries to sign in from the OS-persisted cache alone, no browser round
   * trip — used so a returning solo user doesn't get re-prompted on every
   * `intuneatlas ui` launch. Only meaningful when exactly one account is
   * cached (the common single-person-per-machine case); undefined otherwise.
   */
  trySilentLogin(): Promise<{ sessionId: string; identity: ViewerIdentity } | undefined>;
  /**
   * Reads the caller's session cookie, if any, and returns who they are.
   * Opportunistically re-derives `role` from a silent token refresh on
   * every call — cheap when the cached access token hasn't expired (a
   * local cache read, no network), and bounds how long a role change in
   * Entra takes to actually apply for an already-signed-in browser to
   * roughly the access-token lifetime instead of the full session
   * cookie lifetime. Falls back to the last-known identity on any
   * refresh failure rather than failing the request.
   */
  getSession(cookieHeader: string | undefined): Promise<ViewerIdentity | undefined>;
  /** A live Graph access token for the signed-in viewer, refreshed silently — undefined if there's no valid session. */
  getGraphToken(cookieHeader: string | undefined): Promise<string | undefined>;
  /**
   * A Graph token that may write Intune configuration, for pushing a
   * staged change — asked for only then, never at sign-in. Undefined when
   * it can't be had: no session, or (the usual reason) the app
   * registration hasn't been given the write permission.
   */
  getWriteToken(cookieHeader: string | undefined): Promise<string | undefined>;
  /**
   * Ends the caller's session and purges the underlying account from the
   * persistent cache — not just dropping the cookie. Otherwise the very
   * next page load would call trySilentLogin() and immediately sign the
   * same person back in, making "sign out" a no-op.
   */
  signOut(cookieHeader: string | undefined): Promise<void>;
  /** `Set-Cookie` value that pins a browser to the given session id. */
  /** `secure`: the browser reached this over HTTPS, so the cookie can be kept off plain HTTP altogether. */
  sessionCookie(sessionId: string, secure?: boolean): string;
  /** `Set-Cookie` value that clears a previously-set session cookie. */
  clearSessionCookie(secure?: boolean): string;
}

/**
 * One manager per running server, scoped to the tenant the server was
 * started against — sign-in is deliberately restricted to that tenant
 * (authority is tenant-specific, not `common`), not "any Microsoft account
 * anywhere". Reuses the same public, no-secret multi-tenant client ID the
 * desktop interactive flow already uses (src/config.ts) — PKCE stands in for
 * a client secret here, same as any SPA/mobile auth-code flow.
 *
 * Local solo use and a shared team deployment both go through this exact
 * same sign-in; what differs is just where the server binds (see
 * src/server/staticServer.ts) and, for a solo user, that a cached sign-in
 * skips the visible browser step (trySilentLogin below). What every
 * account gets to *do* once signed in is up to their Intune role, which
 * Graph enforces; what only an Intune or Global Administrator may do is in
 * src/auth/roles.ts.
 */
export async function createWebSessionManager(tenantId: string, clientId: string): Promise<WebSessionManager> {
  // Same cache file src/auth/interactive.ts uses for the CLI's sign-in —
  // one sign-in shared by `ui`, `scan`, and `login`, not a disjoint cache
  // per entry point.
  const cachePlugin = await createMsalCachePlugin(`${tenantId}-${clientId}.bin`);
  const msal = new PublicClientApplication({
    auth: { clientId, authority: `https://login.microsoftonline.com/${tenantId}` },
    cache: cachePlugin ? { cachePlugin } : undefined,
  });
  const crypto = new CryptoProvider();

  // Sessions themselves stay in-memory (a browser just signs in again after
  // a server restart, cheaply — see trySilentLogin), but the underlying
  // Graph tokens they point at persist via cachePlugin above when available.
  const pendingLogins = new Map<string, PendingLogin>();
  const sessions = createSessionStore<Session>(SESSION_MAX_AGE_SECONDS * 1000);

  function prunePendingLogins(): void {
    const cutoff = Date.now() - PENDING_LOGIN_TTL_MS;
    for (const [state, login] of pendingLogins) {
      if (login.createdAt < cutoff) pendingLogins.delete(state);
    }
  }

  function startSession(account: AccountInfo, accessToken?: string): { sessionId: string; identity: ViewerIdentity } {
    const identity = identityFromAccount(account, accessToken);
    const sessionId = randomBytes(24).toString("hex");
    sessions.start(sessionId, { identity, account });
    return { sessionId, identity };
  }

  return {
    async loginRedirectUrl(redirectUri, returnTo) {
      prunePendingLogins();
      const { verifier, challenge } = await crypto.generatePkceCodes();
      const state = randomBytes(16).toString("hex");
      pendingLogins.set(state, { codeVerifier: verifier, createdAt: Date.now(), ...(returnTo ? { returnTo } : {}) });

      return msal.getAuthCodeUrl({
        scopes: DELEGATED_SCOPES,
        redirectUri,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state,
        // Without this, Entra silently reuses whatever Microsoft session is
        // already active in the browser — fine for a single-account user,
        // but this is IT admin tooling, and admins juggling a personal
        // account alongside one or more work/admin accounts are common.
        // Doesn't affect trySilentLogin's cached-account fast path above —
        // this only applies to an actual interactive round trip.
        prompt: "select_account",
      });
    },

    async completeLogin({ code, state, redirectUri }) {
      const pending = pendingLogins.get(state);
      if (!pending) {
        throw new Error("Sign-in expired or was already completed — try again.");
      }
      pendingLogins.delete(state);

      const result = await msal.acquireTokenByCode({
        scopes: DELEGATED_SCOPES,
        redirectUri,
        code,
        codeVerifier: pending.codeVerifier,
      });
      if (!result?.account) {
        throw new Error("Sign-in didn't return an account.");
      }
      return { ...startSession(result.account, result.accessToken), ...(pending.returnTo ? { returnTo: pending.returnTo } : {}) };
    },

    async trySilentLogin() {
      if (!cachePlugin) return undefined;
      const accounts = await msal.getTokenCache().getAllAccounts();
      if (accounts.length !== 1) return undefined; // none cached, or ambiguous — fall back to a real sign-in
      try {
        const result = await msal.acquireTokenSilent({ account: accounts[0], scopes: DELEGATED_SCOPES });
        if (!result?.account) return undefined;
        return startSession(result.account, result.accessToken);
      } catch {
        return undefined; // cached refresh token revoked/expired — fall back to a real sign-in
      }
    },

    async getSession(cookieHeader) {
      const sessionId = readCookie(cookieHeader, SESSION_COOKIE);
      const session = sessions.get(sessionId);
      if (!session) return undefined;
      try {
        const result = await msal.acquireTokenSilent({ account: session.account, scopes: DELEGATED_SCOPES });
        if (result?.account) {
          session.account = result.account;
          session.identity = identityFromAccount(result.account, result.accessToken);
        }
      } catch (error) {
        // Entra no longer honours this sign-in (the account was disabled, its access revoked, the
        // refresh token ran out): the session ends with it, and the browser is sent to sign in again.
        if (signInEnded(error)) {
          sessions.end(sessionId);
          return undefined;
        }
        // Anything else — Entra not reachable, a hiccup — says nothing about the person:
        // the identity already on file stands rather than failing the request.
      }
      return session.identity;
    },

    async getGraphToken(cookieHeader) {
      const sessionId = readCookie(cookieHeader, SESSION_COOKIE);
      const session = sessions.get(sessionId);
      if (!session) return undefined;
      try {
        const result = await msal.acquireTokenSilent({ account: session.account, scopes: DELEGATED_SCOPES });
        return result?.accessToken;
      } catch {
        return undefined;
      }
    },

    async getWriteToken(cookieHeader) {
      const sessionId = readCookie(cookieHeader, SESSION_COOKIE);
      const session = sessions.get(sessionId);
      if (!session) return undefined;
      try {
        // The sign-in's refresh token is good for any permission the app registration has been
        // consented for — so this succeeds without another prompt exactly when write was granted.
        const result = await msal.acquireTokenSilent({ account: session.account, scopes: WRITE_SCOPES });
        return result?.accessToken;
      } catch {
        return undefined;
      }
    },

    async signOut(cookieHeader) {
      const sessionId = readCookie(cookieHeader, SESSION_COOKIE);
      const session = sessions.get(sessionId);
      sessions.end(sessionId);
      if (session) {
        try {
          await msal.getTokenCache().removeAccount(session.account);
        } catch {
          // Best effort — worst case the cache still has it and a future
          // trySilentLogin() offers this account again; the browser session
          // itself is already gone either way.
        }
      }
    },

    // Never Secure on plain HTTP (the solo run on localhost): a browser silently drops such a
    // cookie. Secure whenever the request came in over HTTPS, which is every shared deployment.
    sessionCookie(sessionId, secure = false) {
      return `${SESSION_COOKIE}=${sessionId}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? "; Secure" : ""}`;
    },

    clearSessionCookie(secure = false) {
      return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
    },
  };
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}
