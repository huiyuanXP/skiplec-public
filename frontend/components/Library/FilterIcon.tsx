import { useId } from 'react'

/** Funnel behind a magnifying glass: the shared icon for filtering and searching a list. */
export function FilterIcon({ className }: { className?: string }): JSX.Element {
  const maskId = useId().replace(/:/g, '')
  return (
    <svg
      viewBox="0 0 24 24"
      width={20}
      height={20}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x="-2" y="-2" width="32" height="28">
        <rect x="-2" y="-2" width="32" height="28" fill="#fff" stroke="none" />
        <g fill="#000" stroke="#000" strokeWidth="5">
          <circle cx="15" cy="14.6" r="4.6" />
          <path d="M18.31 17.91L21.31 20.91" />
        </g>
      </mask>
      <g mask={`url(#${maskId})`}>
        <path d="M2 3h13l-5 5.6V13l-3 1.6V8.6z" />
      </g>
      <circle cx="15" cy="14.6" r="4.6" />
      <path d="M18.31 17.91L21.31 20.91" />
    </svg>
  )
}
