/**
 * dnd-kit swallows every click on the document for 50ms after a drag ends, so that the release does not
 * count as a click. A test on a fast machine reaches its next click within that time.
 */
export const dragClickGuardLifted = () => new Promise<void>((resolve) => setTimeout(resolve, 60))
