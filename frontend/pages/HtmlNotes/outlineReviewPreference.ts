const STORAGE_KEY = 'skiplec.reviewOutlineBeforeGenerating'

/** Whether new chaptered notes pause after the outline for the user to edit it; on unless switched off. */
export function getReviewOutlinePreference(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

export function setReviewOutlinePreference(review: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(review))
  } catch {
    // Storage can be unavailable (private mode); the choice then lasts for this page load only.
  }
}
