import type { ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { ModalFrame } from '@/components/ui/ModalFrame'

// The mobile drawer's transform would otherwise contain the fixed backdrop.
export function MapDialog({ children, ...props }: ComponentProps<typeof ModalFrame>): JSX.Element {
  return createPortal(
    <ModalFrame {...props}>
      <div className="flex flex-col gap-3">{children}</div>
    </ModalFrame>,
    document.body,
  )
}
