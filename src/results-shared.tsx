import { Toast } from '@base-ui/react/toast'
import { cn } from 'cn'
import { AlertCircle, ArrowDown, ArrowUp, ArrowUpDown, Info } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { HTMLAttributes, ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import type { ProbeRow } from '@/desktop/contract'
import type { SortDir } from '@/result-model'

export const resultCell = 'probe-result-cell truncate border-b border-border px-2 py-2'
export const metricCell = `${resultCell} text-center`
export const endpointCell = `${resultCell} sticky left-0 z-10 border-r text-left`
export const actionsCell = `${resultCell} sticky right-0 z-10 border-l pr-3 text-right`

export type RowFeedbackItem = {
  key: string
  message: string
  error: boolean
  retry?: { disabled: boolean; run: () => void }
}

export function useCopyFeedback() {
  const { add } = Toast.useToastManager()
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyTimer = useRef<number | undefined>(undefined)

  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  async function copyValue(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopiedKey(null), 1500)
    } catch {
      setCopiedKey(null)
      add({ title: '无法写入剪贴板', type: 'error' })
    }
  }

  return { copiedKey, copyValue }
}

export function formatLatency(latency: number | null | undefined) {
  return latency == null ? '—' : `${latency.toFixed(1)} ms`
}

export function ProbeOutcome({ row, testing }: { row?: ProbeRow | null; testing?: boolean }) {
  if (testing) {
    return (
      <span className="probe-outcome-progress inline-flex items-center gap-1.5">
        <span
          className="probe-cell-dot size-1.5 animate-pulse rounded-full bg-dot-status-working"
          aria-hidden="true"
        />
        {row ? (
          <span className="probe-outcome-progress-count">
            <span className="sr-only">测速中：</span>
            {row.received}/{row.sent}
          </span>
        ) : (
          '测速中'
        )}
      </span>
    )
  }
  if (!row?.sent) return '—'

  const { received, sent } = row
  const tone =
    received === sent ? 'text-status-ok' : received === 0 ? 'text-destructive' : 'text-status-warn'
  return (
    <span className={`probe-outcome font-medium ${tone}`}>
      {received}/{sent}
    </span>
  )
}

export function SortHeaderButton({
  label,
  active,
  dir,
  onClick,
}: {
  label: string
  active: boolean
  dir: SortDir
  onClick: () => void
}) {
  const Icon = active ? (dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown
  return (
    <button
      type="button"
      className={`probe-sort-button inline-flex items-center gap-1 rounded-sm px-1 py-0.5 transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30 ${
        active ? 'text-foreground' : ''
      }`}
      onClick={onClick}
    >
      <span>{label}</span>
      <Icon className="size-3 shrink-0" aria-hidden="true" />
    </button>
  )
}

export function RowFeedbackPopover({
  endpoint,
  items,
  onDismiss,
}: {
  endpoint: string
  items: RowFeedbackItem[]
  onDismiss?: (keys: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const hasError = items.some((item) => item.error)
  const retry = [...items].reverse().find((item) => item.retry)?.retry
  const keys = items.map((item) => item.key)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`查看 ${endpoint} 的操作反馈`}
            className="probe-row-feedback-trigger size-6 shrink-0 border border-transparent hover:border-border hover:bg-background aria-expanded:border-border aria-expanded:bg-background"
          />
        }
      >
        {hasError ? (
          <AlertCircle className="size-3.5 text-destructive" aria-hidden="true" />
        ) : (
          <Info className="size-3.5 text-status-warn" aria-hidden="true" />
        )}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="probe-row-feedback-popover flex w-72 flex-col gap-2.5 text-left"
      >
        <div className="probe-row-feedback-header flex items-center justify-between gap-2">
          <span
            className={`probe-row-feedback-title font-medium ${
              hasError ? 'text-destructive' : 'text-status-warn'
            }`}
          >
            {hasError ? '重测失败' : '操作提示'}
          </span>
          <span className="probe-row-feedback-endpoint truncate font-mono text-[0.6875rem] text-muted-foreground">
            {endpoint}
          </span>
        </div>
        <div className="probe-row-feedback-messages flex flex-col gap-1">
          {items.map((item) => (
            <p
              key={item.key}
              className="probe-row-feedback-message whitespace-normal wrap-anywhere text-xs/relaxed text-foreground"
            >
              {item.message}
            </p>
          ))}
        </div>
        {(onDismiss || retry) && (
          <div className="probe-row-feedback-footer flex items-center justify-end gap-1.5 border-t border-border pt-2">
            {onDismiss && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setOpen(false)
                  onDismiss(keys)
                }}
              >
                忽略
              </Button>
            )}
            {retry && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={retry.disabled}
                onClick={() => {
                  setOpen(false)
                  retry.run()
                }}
              >
                重试
              </Button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

const toolbarFocusGroup = { focusgroup: 'toolbar wrap' } as HTMLAttributes<HTMLDivElement>

export function BulkActionBar({
  count,
  className,
  countClassName,
  statusMessage,
  children,
}: {
  count: number
  className?: string
  countClassName?: string
  statusMessage?: string
  children: ReactNode
}) {
  const toolbarRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if ('focusGroup' in HTMLElement.prototype) return
    const bar = toolbarRef.current
    if (!bar) return
    const toolbar: HTMLDivElement = bar

    const buttons = [...toolbar.querySelectorAll<HTMLButtonElement>('button')]
    if (buttons.length === 0) return

    const activeIndex = buttons.findIndex((button) => button.tabIndex === 0)
    const initialIndex = activeIndex >= 0 ? activeIndex : 0
    buttons.forEach((button, index) => {
      button.tabIndex = index === initialIndex ? 0 : -1
    })

    function handleFocusIn(event: FocusEvent) {
      if (!(event.target instanceof HTMLButtonElement)) return
      const currentButtons = [...toolbar.querySelectorAll<HTMLButtonElement>('button')]
      if (!currentButtons.includes(event.target)) return
      for (const button of currentButtons) {
        button.tabIndex = button === event.target ? 0 : -1
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      const currentButtons = [...toolbar.querySelectorAll<HTMLButtonElement>('button')]
      if (currentButtons.length === 0) return

      const activeButton =
        document.activeElement instanceof HTMLButtonElement &&
        currentButtons.includes(document.activeElement)
          ? document.activeElement
          : event.target instanceof Element
            ? event.target.closest('button')
            : null
      const currentIndex = activeButton ? currentButtons.indexOf(activeButton) : -1
      if (currentIndex === -1) return

      const rtl = getComputedStyle(toolbar).direction === 'rtl'
      let nextIndex: number | null = null
      if (event.key === 'ArrowRight') nextIndex = currentIndex + (rtl ? -1 : 1)
      else if (event.key === 'ArrowLeft') nextIndex = currentIndex + (rtl ? 1 : -1)
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = currentButtons.length - 1

      if (nextIndex === null) return
      event.preventDefault()
      const wrapped = (nextIndex + currentButtons.length) % currentButtons.length
      currentButtons[wrapped].focus()
    }

    toolbar.addEventListener('focusin', handleFocusIn)
    toolbar.addEventListener('keydown', handleKeyDown)
    return () => {
      toolbar.removeEventListener('focusin', handleFocusIn)
      toolbar.removeEventListener('keydown', handleKeyDown)
    }
  }, [children])

  return (
    <div className="probe-bulk-dock pointer-events-none absolute inset-x-3 bottom-4 z-30 flex justify-center">
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label="批量操作"
        {...toolbarFocusGroup}
        className={cn(
          'probe-bulk-bar pointer-events-auto flex max-w-full items-center gap-2.5 overflow-x-auto rounded-xl border border-border bg-popover/95 py-2 pr-2 pl-3.5 text-popover-foreground shadow-floating supports-backdrop-filter:backdrop-blur-md',
          className,
        )}
      >
        <span
          className={cn(
            'probe-bulk-count shrink-0 text-xs whitespace-nowrap text-muted-foreground select-none',
            countClassName,
          )}
        >
          已选{' '}
          <strong className="font-mono font-semibold text-foreground tabular-nums">{count}</strong>{' '}
          项
        </span>
        <Separator
          orientation="vertical"
          className="probe-bulk-separator h-4 border-l border-border bg-transparent data-vertical:w-0 data-vertical:self-center"
        />
        <fieldset
          aria-label="批量操作按钮"
          className="probe-bulk-actions m-0 flex shrink-0 items-center gap-2 border-0 p-0"
        >
          {children}
        </fieldset>
      </div>
      <output className="sr-only">{statusMessage ?? ''}</output>
    </div>
  )
}
