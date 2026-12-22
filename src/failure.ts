export class Failure extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function invalid(message: string): Failure {
  return new Failure(400, "invalid_request_error", message)
}

export function codexFailure(message: string): Failure {
  if (/usage limit|rate limit|too many requests|\b429\b/i.test(message)) return new Failure(429, "rate_limit_exceeded", message)
  if (/\b401\b|not logged in|unauthorized|sign(ed)? in again|refresh token/i.test(message)) return new Failure(401, "codex_not_signed_in", message)
  if (/context window|context length/i.test(message)) return new Failure(400, "context_length_exceeded", message)
  return new Failure(502, "codex_error", message)
}
