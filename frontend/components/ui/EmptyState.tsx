import type { ReactNode } from 'react'

interface EmptyStateProps {
  title: string
  children?: ReactNode
  figure?: ReactNode
  action?: ReactNode
}

export function EmptyState({ title, children, figure, action }: EmptyStateProps) {
  return (
    <div className="mx-auto flex w-full max-w-md flex-col items-center gap-row py-section text-center">
      {figure != null && <div aria-hidden="true">{figure}</div>}
      <h2 className="font-serif text-xl font-medium">{title}</h2>
      {children != null && <div className="text-sm text-muted-foreground">{children}</div>}
      {action != null && <div className="mt-row">{action}</div>}
    </div>
  )
}
