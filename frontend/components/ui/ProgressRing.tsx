import { cn } from '@/lib/utils'

interface ProgressRingProps {
  /** Completion, 0-1. */
  value: number
  /** Accessible name: what the ring measures. */
  label: string
  /** Outer diameter in px. */
  size?: number
  /** Completion rests on reading alone, with no answered question behind it: the arc is drawn softer. */
  toVerify?: boolean
  /** Show the percentage in the middle (hidden below ~36px). */
  showValue?: boolean
  className?: string
}

/** A ring that fills clockwise from the top; the arc is solid once the value is verified and softer while it is not. */
export function ProgressRing({ value, label, size = 40, toVerify = false, showValue = true, className }: ProgressRingProps) {
  const clamped = Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), 1)
  const percent = Math.round(clamped * 100)
  const large = size >= 56
  const stroke = Math.min(3, size / 8)
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius
  const centre = size / 2

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      data-to-verify={toVerify ? 'true' : undefined}
      className={cn('relative inline-flex shrink-0 items-center justify-center', className)}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden="true">
        <circle cx={centre} cy={centre} r={radius} fill="none" strokeWidth={stroke} className="stroke-foreground/10" />
        <circle
          cx={centre}
          cy={centre}
          r={radius}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - clamped)}
          className={cn(
            'transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none',
            toVerify ? 'stroke-foreground/45' : 'stroke-foreground',
          )}
        />
      </svg>
      {showValue && size >= 36 && (
        <span className={cn('absolute font-medium tabular-nums text-foreground/80', large ? 'text-base' : 'text-[10px]')}>
          {large ? `${percent}%` : percent}
        </span>
      )}
    </div>
  )
}
