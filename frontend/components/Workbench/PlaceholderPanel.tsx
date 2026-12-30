import type { PanelDefinition } from './panelTypes'

interface PlaceholderPanelProps {
  icon: PanelDefinition['icon']
  title: string
  description: string
}

/** Holds a panel's slot until its real content ships (MindMap, Vibe Study). */
export function PlaceholderPanel({ icon: Icon, title, description }: PlaceholderPanelProps): JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <span className="flex size-10 items-center justify-center rounded-xl bg-foreground/[0.06] text-foreground/70 ring-1 ring-inset ring-border">
        <Icon aria-hidden="true" className="size-5" />
      </span>
      <h2 className="font-serif text-base font-medium text-foreground">{title}</h2>
      <p className="max-w-[28ch] text-sm text-muted-foreground">{description}</p>
    </div>
  )
}
