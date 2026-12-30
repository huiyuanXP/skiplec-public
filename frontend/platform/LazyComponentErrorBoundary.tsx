import { Component, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

interface LazyComponentErrorBoundaryProps {
  inline: boolean
  onRetry: () => void
  children: ReactNode
}

interface LazyComponentErrorBoundaryState {
  failed: boolean
}

/** Keep a failed lazy slot chunk local instead of escalating to the app error boundary. */
class LazyComponentErrorBoundary extends Component<
  LazyComponentErrorBoundaryProps,
  LazyComponentErrorBoundaryState
> {
  state: LazyComponentErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): LazyComponentErrorBoundaryState {
    return { failed: true }
  }

  componentDidCatch(error: unknown): void {
    console.error('Failed to load lazy slot component', error)
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    if (this.props.inline) return null
    return <PanelLoadError onRetry={this.props.onRetry} />
  }
}

function PanelLoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      className="flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center gap-2 p-4 text-sm text-muted-foreground"
    >
      <span>{t('Could not load this panel.')}</span>
      <button
        type="button"
        onClick={onRetry}
        className="text-xs font-medium text-foreground underline underline-offset-2"
      >
        {t('Retry')}
      </button>
    </div>
  )
}

export { LazyComponentErrorBoundary }
