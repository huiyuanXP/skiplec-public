import { useCallback, useRef } from 'react'
import { refreshPlugins } from '../../platform/optionalPlugins'

/**
 * Hold plugin list refreshes while a plugin's documents dialog is open, so deleting its
 * last document leaves the dialog and its Trash entry in place. Changes reported after
 * the dialog closes refresh at once, which brings back rows an Undo restored.
 */
export function usePluginDialogRefresh() {
  const openRef = useRef(false)
  const changedRef = useRef(false)
  const open = useCallback(() => {
    openRef.current = true
    changedRef.current = false
  }, [])
  const close = useCallback(() => {
    openRef.current = false
    if (!changedRef.current) return
    changedRef.current = false
    void refreshPlugins()
  }, [])
  const onChanged = useCallback(() => {
    if (openRef.current) changedRef.current = true
    else void refreshPlugins()
  }, [])
  return { open, close, onChanged }
}
