import { cn } from '@/lib/utils'

export function SkipLecLogo({ className }: { className?: string }) {
  return (
    <span className={cn('flex items-center gap-2', className)}>
      <svg viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg" className="size-7" aria-hidden="true">
        <rect width="28" height="28" rx="6" fill="currentColor" />
        <text
          x="14"
          y="19.5"
          style={{ fontFamily: 'var(--font-brand)' }}
          fontSize="15"
          fontWeight="500"
          fill="oklch(var(--background))"
          textAnchor="middle"
        >
          sl
        </text>
      </svg>
      <span className="font-serif text-lg font-medium tracking-tight">skip lec</span>
    </span>
  )
}
