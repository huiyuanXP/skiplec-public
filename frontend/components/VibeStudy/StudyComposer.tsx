import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { controlFieldInner, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { ComposerShell } from '../Composer/ComposerShell'

interface Props {
  label: string
  placeholder: string
  autoFocus?: boolean
  disabled?: boolean
  onSend: (text: string) => void
  onCancel?: () => void
  draft?: string
  onDraft?: (text: string) => void
  model?: ReactNode
  effort?: ReactNode
}

/** Drafts can be shared by a card and its expanded view. */
export function StudyComposer({
  label,
  placeholder,
  autoFocus,
  disabled,
  onSend,
  onCancel,
  draft,
  onDraft,
  model,
  effort,
}: Props) {
  const { t } = useTranslation()
  const [local, setLocal] = useState('')
  const text = draft ?? local
  const setText = onDraft ?? setLocal
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 136) + 'px'
  }, [text])
  const submit = () => {
    if (disabled || !text.trim()) return
    onSend(text.trim())
    setText('')
  }
  return (
    <ComposerShell
      model={model}
      effort={effort}
      actions={
        <Tooltip>
          <button
            type="button"
            aria-label={t('Send question')}
            className={cn(controlPrimaryButton, 'size-8 px-0 [@media(pointer:coarse)]:size-10')}
            onClick={submit}
            disabled={disabled || !text.trim()}
          >
            <ArrowUp aria-hidden="true" />
          </button>
        </Tooltip>
      }
    >
      <textarea
        ref={input}
        rows={1}
        maxLength={2000}
        autoFocus={autoFocus}
        aria-label={label}
        placeholder={placeholder}
        value={text}
        className={cn(controlFieldInner, 'min-h-8 resize-none px-1 py-1.5 leading-5')}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            submit()
          }
          if (e.key === 'Escape' && onCancel) {
            e.stopPropagation()
            onCancel()
          }
        }}
      />
    </ComposerShell>
  )
}
