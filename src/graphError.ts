/**
 * Microsoft Graph answered, and the answer was an error. Carries what a
 * caller decides by — the HTTP status, Graph's own error code and the
 * answer's body — so that no decision ("is this policy gone?", "may this
 * person read it?") hangs on how the message happens to be worded.
 */
export class GraphError extends Error {
  readonly status: number;
  /** Graph's `error.code` ("BadRequest", "Forbidden", …), where the answer has one. */
  readonly code: string | undefined;
  /** The answer as Graph sent it. Intune often puts its real reason in here, as JSON inside the message. */
  readonly body: string;

  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = "GraphError";
    this.status = status;
    this.body = body;
    this.code = codeOf(body);
  }
}

function codeOf(body: string): string | undefined {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } }).error?.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Whether Graph answered with one of these statuses — false for anything that isn't Graph answering at all. */
export function graphAnswered(error: unknown, ...statuses: number[]): error is GraphError {
  return error instanceof GraphError && statuses.includes(error.status);
}
