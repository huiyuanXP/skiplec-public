// Shared rendering components receive local-only service dependencies in this build.
export const API_BASE_URL = ''
export const getAuthToken = () => null
export const getAuthHeaders = (): Record<string, string> => ({})
export class ApiError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 0) {
    super(message)
    this.statusCode = statusCode
  }
}
export const authFetch = (input: string | URL, init?: RequestInit) => fetch(input, init)
export const captureError = (error: unknown) => (error instanceof Error ? error.message : String(error))
export const apiService = {}
