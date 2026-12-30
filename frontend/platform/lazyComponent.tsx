import { Suspense, lazy, useState, type ComponentType, type ReactNode } from 'react'
import { LazyComponentErrorBoundary } from './LazyComponentErrorBoundary'

const DEFAULT_FALLBACK = <div className="h-full min-h-0 w-full flex-1" />

export interface LazyComponentOptions {
  fallback?: ReactNode
  /** Inline slots render nothing when loading or when their chunk fails. */
  inline?: boolean
}

/** Wrap a slot component in React.lazy while keeping slot registration synchronous. */
export function lazyComponent<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
  options: LazyComponentOptions = {},
): ComponentType<P> {
  const fallback = options.fallback === undefined ? DEFAULT_FALLBACK : options.fallback
  const inline = options.inline ?? options.fallback === null
  let Lazy = lazy(loader) as unknown as ComponentType<P>
  return function LazySlotComponent(props: P) {
    const [attempt, setAttempt] = useState(0)
    return (
      <LazyComponentErrorBoundary
        key={attempt}
        inline={inline}
        onRetry={() => {
          Lazy = lazy(loader) as unknown as ComponentType<P>
          setAttempt((value) => value + 1)
        }}
      >
        <Suspense fallback={fallback}>
          <Lazy {...props} />
        </Suspense>
      </LazyComponentErrorBoundary>
    )
  }
}
