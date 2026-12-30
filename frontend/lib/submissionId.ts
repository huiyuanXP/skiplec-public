/** Identifies one user submission, so the server recognizes a retry of it. */
export function newSubmissionId(): string {
  // crypto.randomUUID is missing on a self-hosted page opened over plain HTTP.
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}
