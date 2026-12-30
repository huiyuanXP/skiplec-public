import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Copy } from 'lucide-react'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { captureError } from '../../lib/errors'

const COPIED_FEEDBACK_MS = 1500

interface CopyButtonProps {
  /** Text placed on the clipboard. */
  readonly text: string
  /** Accessible name; defaults to "Copy". */
  readonly label?: string
  readonly className?: string
}

/** Copies `text` to the clipboard and shows a check mark for a moment. */
export function CopyButton({ text, label, className }: CopyButtonProps): JSX.Element {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const [copied, setCopied] = useState(false)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
    },
    [],
  )

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
    } catch (error) {
      captureError(error, 'chat-copy')
      return
    }
    setCopied(true)
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
    resetTimerRef.current = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS)
  }

  const name = copied ? t('Copied') : t(label ?? 'Copy')
  return (
    <Tooltip>
      <button
        {...interfaceLanguage}
        type="button"
        onClick={() => void handleCopy()}
        aria-label={name}
        className={cn(
          'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5',
          className,
        )}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </button>
    </Tooltip>
  )
}
