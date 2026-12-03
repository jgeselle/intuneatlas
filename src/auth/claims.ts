/**
 * The `wids` claim (Entra directory role template ids) of a JWT access
 * token, read without verifying it: the token came straight from Entra to
 * this process. Server-side only — see roles.ts for what it decides.
 */
export function widsOfAccessToken(token: string | undefined): unknown {
  try {
    return token ? (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as { wids?: unknown }).wids : undefined;
  } catch {
    return undefined;
  }
}
