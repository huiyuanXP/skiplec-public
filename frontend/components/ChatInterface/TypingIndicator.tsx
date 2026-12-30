export interface TypingIndicatorProps {
  /** What the agent is doing while no answer text has arrived yet. */
  label: string
}

export function TypingIndicator({ label }: TypingIndicatorProps): JSX.Element {
  return (
    <div className="flex" role="status">
      <div className="flex items-center gap-2 rounded-2xl rounded-tl-sm bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
        <div className="flex items-center gap-1" aria-hidden="true">
          <span
            className="size-1.5 rounded-full bg-muted-foreground/40 animate-bounce"
            style={{ animationDelay: '0ms' }}
          />
          <span
            className="size-1.5 rounded-full bg-muted-foreground/40 animate-bounce"
            style={{ animationDelay: '150ms' }}
          />
          <span
            className="size-1.5 rounded-full bg-muted-foreground/40 animate-bounce"
            style={{ animationDelay: '300ms' }}
          />
        </div>
        <span>{label}</span>
      </div>
    </div>
  )
}
