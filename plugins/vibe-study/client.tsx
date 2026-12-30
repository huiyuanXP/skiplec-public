/**
 * Optional Vibe Study client plugin entry. The feature code stays in
 * frontend/components/VibeStudy; M8 moves it into a standalone package.
 */
import { vibeStudyPlugin } from '../../frontend/components/VibeStudy/plugin'

export const name = vibeStudyPlugin.name
export const inject = vibeStudyPlugin.inject
export const apply = vibeStudyPlugin.apply
export default vibeStudyPlugin
