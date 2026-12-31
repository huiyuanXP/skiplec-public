type Listener = () => void

const CHANNEL_NAME = 'skiplec-model-config'

const listeners = new Set<Listener>()
let channel: BroadcastChannel | null = null

/** Tells mounted readers in this tab and other open tabs that endpoint or Provider model settings changed. */
export function announceModelConfigChange(): void {
  for (const listener of [...listeners]) listener()
  if (typeof BroadcastChannel === 'undefined') return
  if (channel) {
    channel.postMessage(CHANNEL_NAME)
    return
  }
  // No listener is mounted in this tab, so a temporary channel carries the change to other tabs.
  const sender = new BroadcastChannel(CHANNEL_NAME)
  sender.postMessage(CHANNEL_NAME)
  sender.close()
}

/** Subscribes to model-setting changes until the returned function runs. */
export function onModelConfigChange(listener: Listener): () => void {
  listeners.add(listener)
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = () => {
      for (const current of [...listeners]) current()
    }
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      channel?.close()
      channel = null
    }
  }
}
