import { ApiError } from '../../services/api'

/** Reports reach the server this often while the reader scrolls; the first report of a document goes at once. */
export const REPORT_INTERVAL_MS = 5000

/** Reading fractions are stored and drawn in whole percents. */
export const roundReadingFraction = (value: number) => Math.round(value * 100) / 100

/** A rejection other than 404, 408 or 429 will not succeed when sent again. */
export const isPermanentReadingRejection = (error: unknown): boolean =>
  error instanceof ApiError &&
  error.statusCode >= 400 &&
  error.statusCode < 500 &&
  error.statusCode !== 404 &&
  error.statusCode !== 408 &&
  error.statusCode !== 429
