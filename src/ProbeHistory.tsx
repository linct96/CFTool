import { Toast } from '@base-ui/react/toast'
import { api } from '@/desktop/api'
import { History } from 'lucide-react'
import { useRef, useState } from 'react'
import type { HistoryDetail, HistoryEntry, HistoryKind, HistoryStatus } from '@/desktop/contract'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from '@/components/ui/item'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { ToastViewport } from '@/components/ui/toast'

export const historyStatusLabels = {
  interrupted: '已中断',
  paused: '已暂停',
  failed: '未完成',
  completed: '已完成',
  archived: '旧版归档 · 只读',
}

export type HistoryReplay = { entry: HistoryEntry; detail: HistoryDetail }
const historyDate = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium',
  timeStyle: 'medium',
  timeZone: 'UTC',
})

export function formatHistoryDate(startedAt: number) {
  return `${historyDate.format(startedAt)} UTC`
}

export function canResumeHistory(status: HistoryStatus) {
  return status === 'interrupted' || status === 'paused' || status === 'failed'
}

export function ProbeHistory({
  kind,
  open,
  onOpenChange,
  disabled,
  deleteDisabled,
  writingIds,
  pendingDeletes,
  onPendingChange,
  onView,
  onDelete,
}: {
  kind: HistoryKind
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled: boolean
  deleteDisabled: boolean
  writingIds?: ReadonlySet<string>
  pendingDeletes: ReadonlySet<string>
  onPendingChange: (id: string, pending: boolean) => void
  onView: (replay: HistoryReplay) => void
  onDelete: (id: string) => void
}) {
  const { add, close } = Toast.useToastManager()
  const heading = useRef<HTMLHeadingElement>(null)
  const deletionVersion = useRef(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const visibleEntries = entries.filter(({ id }) => !pendingDeletes.has(id))
  const sheetTitle = kind === 'cfst' ? 'CFST 初筛历史' : 'Xray 测速历史'

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  function changeOpen(next: boolean) {
    if (busy) return
    onOpenChange(next)
    if (next) {
      setEntries([])
      void perform(async () => {
        let version: number
        let loaded: HistoryEntry[]
        do {
          version = deletionVersion.current
          loaded = await api.list_probe_history({ kind })
        } while (version !== deletionVersion.current)
        setEntries(loaded)
      })
    }
  }

  function view(entry: HistoryEntry) {
    void perform(async () => {
      const detail = await api.read_probe_history({ id: entry.id, kind: entry.kind })
      onView({ entry, detail })
      onOpenChange(false)
    })
  }

  async function commitDelete(id: string) {
    try {
      await api.delete_probe_history({ id })
      deletionVersion.current += 1
      setEntries((current) => current.filter((entry) => entry.id !== id))
      onDelete(id)
    } catch (err) {
      add({ title: '删除测速记录失败', description: String(err), type: 'error', priority: 'high' })
    } finally {
      onPendingChange(id, false)
    }
  }

  function remove(entry: HistoryEntry) {
    const { id } = entry
    if (entry.status === 'archived' || deleteDisabled || pendingDeletes.has(id)) return
    heading.current?.focus()
    onPendingChange(id, true)
    let undone = false
    const date = formatHistoryDate(entry.startedAt)
    const toastId = add({
      title: '已移除测速记录',
      description: date,
      onClose: () => {
        if (!undone) void commitDelete(id)
      },
      actionProps: {
        children: '撤销',
        'aria-label': `撤销移除 ${date} 的测速记录`,
        onClick: () => {
          undone = true
          onPendingChange(id, false)
          close(toastId)
        },
      },
    })
  }

  return (
    <Sheet open={open} onOpenChange={changeOpen}>
      <SheetTrigger render={<Button variant="outline" disabled={disabled} />}>
        <History data-icon="inline-start" aria-hidden="true" />
        历史
      </SheetTrigger>
      <SheetContent className="probe-history-sheet max-w-[min(28rem,92vw)]">
        <SheetHeader className="probe-history-header">
          <SheetTitle ref={heading} tabIndex={-1} className="probe-history-title">
            {sheetTitle}
          </SheetTitle>
        </SheetHeader>
        {error && (
          <Alert variant="destructive" className="probe-history-error mx-4 my-2 w-auto shrink-0">
            <AlertDescription className="probe-history-error-message wrap-anywhere">
              {error}
            </AlertDescription>
          </Alert>
        )}
        {busy && (
          <output className="probe-history-status block border-b border-border bg-sidebar px-4 py-1.5 text-muted-foreground">
            处理中…
          </output>
        )}
        <div className="probe-history-list min-h-0 flex-1 overflow-y-auto px-3 py-2">
          {visibleEntries.length > 0 ? (
            <ItemGroup aria-label={sheetTitle} className="probe-history-entries gap-1">
              {visibleEntries.map((entry) => (
                <Item
                  key={entry.id}
                  size="sm"
                  variant="outline"
                  render={<li className="probe-history-entry bg-background hover:bg-muted/40" />}
                >
                  <ItemContent className="probe-history-entry-content">
                    <ItemTitle>
                      <time
                        className="probe-history-timestamp font-mono tabular-nums"
                        dateTime={new Date(entry.startedAt).toISOString()}
                      >
                        {formatHistoryDate(entry.startedAt)}
                      </time>
                    </ItemTitle>
                    <ItemDescription className="probe-history-entry-status">
                      {historyStatusLabels[entry.status]}
                      {entry.status === 'archived' && '，不可删除'}
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="probe-history-actions ml-auto">
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={busy || writingIds?.has(entry.id)}
                      onClick={() => view(entry)}
                    >
                      查看
                    </Button>
                    {entry.status !== 'archived' && (
                      <Button
                        variant="destructive"
                        size="xs"
                        disabled={busy || deleteDisabled}
                        onClick={() => remove(entry)}
                      >
                        删除
                      </Button>
                    )}
                  </ItemActions>
                </Item>
              ))}
            </ItemGroup>
          ) : (
            !busy &&
            !error && (
              <Empty className="probe-history-empty">
                <EmptyHeader>
                  <EmptyTitle>暂无测速历史</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )
          )}
        </div>
        {open && <ToastViewport className="absolute right-3 bottom-3" />}
      </SheetContent>
    </Sheet>
  )
}
