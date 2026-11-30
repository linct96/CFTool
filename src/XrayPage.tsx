import { Toast } from '@base-ui/react/toast'
import { useStore } from '@tanstack/react-form'
import { Play, ShieldCheck, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { NetworkPromptDialog } from '@/NetworkPromptDialog'
import {
  ProbeHistory,
  canResumeHistory,
  formatHistoryDate,
  historyStatusLabels,
} from '@/ProbeHistory'
import type { HistoryReplay } from '@/ProbeHistory'
import type { ProbeBarTone, ProbeStatusBarConfig } from '@/ProbeStatusBar'
import { SourceEditor } from '@/SourceEditor'
import { formatXraySummary } from '@/XrayQuickConfigPopover'
import { XrayResults } from '@/XrayResults'
import type { RowProbeControls } from '@/XrayResults'
import { Alert, AlertDescription } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Label } from '@/components/ui/label'
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs'
import { ToastViewport } from '@/components/ui/toast'
import { api } from '@/desktop/api'
import type { FavoriteEntry, ProbeStage, RowEvent } from '@/desktop/contract'
import { openProbeProgress } from '@/probe-progress'
import { rowProbeKey } from '@/result-model'
import type {
  FavoriteRowSnapshot,
  LiveProbeState,
  RowProbe,
  RowProbeUpdate,
  RowProbeUpdates,
} from '@/result-model'
import type { FavoritesController } from '@/use-favorites'
import type { OperationSession } from '@/use-operation'
import type { useProbeInput } from '@/use-probe-input'
import { useProbeRecords } from '@/use-probe-records'
import type { XraySettingsController } from '@/use-xray-settings-form'
import { defaultXraySettings, xrayNumberSettings } from '@/xray-settings-schema'
import { countActiveNodes, countActiveTargets } from '@/xray-targets'

function formatRowTaskLabel(target: RowProbe) {
  return `重测 Xray · 节点 #${target.node} · ${target.endpoint}`
}

function snapshotToFavoriteEntry(
  snapshot: FavoriteRowSnapshot,
  savedAt = Date.now(),
): FavoriteEntry {
  return {
    endpoint: snapshot.endpoint,
    notes: snapshot.notes,
    xray: snapshot.xray.map((item) => ({
      nodeName: item.nodeName,
      nodeFingerprint: item.nodeFingerprint,
      row: item.row,
    })),
    savedAt,
  }
}

const xrayStageLabels: Record<ProbeStage, string> = {
  checkingNetwork: '正在检查 TUN/VPN 和代理…',
  preparingTask: '正在准备 Xray 测速…',
  cfst: 'CFST 初筛',
  preparingXray: '正在准备 Xray…',
  xray: 'Xray 测速',
  savingResults: '正在保存测速结果…',
  completed: 'Xray 测速完成 · 已保存历史',
  paused: '已暂停 · 可从历史继续',
  failed: '未完成 · 可从历史继续',
}

export type HandoffRunRequest = {
  id: number
  targetsText: string
}

export function useXrayView({
  desktop,
  running,
  otherBusy,
  updating,
  session,
  xraySettings,
  targetStorage,
  nodeStorage,
  favorites,
  visible,
  handoffRun,
  onHandoffHandled,
  onCloseQuickConfig,
  onOpenSettings,
}: {
  desktop: boolean
  running: boolean
  otherBusy: boolean
  updating: boolean
  session: OperationSession
  xraySettings: XraySettingsController
  targetStorage: ReturnType<typeof useProbeInput>
  nodeStorage: ReturnType<typeof useProbeInput>
  favorites: FavoritesController
  visible: boolean
  handoffRun: HandoffRunRequest | null
  onHandoffHandled: () => void
  onCloseQuickConfig: () => void
  onOpenSettings: () => void
}) {
  const { form: settingsForm, status: settingsStatus } = xraySettings
  const settingsBlocked =
    settingsStatus.state === 'loading' || settingsStatus.state === 'load-error'
  const parallel = useStore(settingsForm.store, ({ values }) => values.parallel)
  const { min, max } = xrayNumberSettings.parallel
  const rowLimit =
    parallel !== null && Number.isInteger(parallel) && parallel >= min && parallel <= max
      ? parallel
      : defaultXraySettings.parallel

  const targetsText = targetStorage.value
  const vlessNodes = nodeStorage.value
  const targetCount = countActiveTargets(targetsText)
  const nodeCount = countActiveNodes(vlessNodes)

  const { add, close } = Toast.useToastManager()
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [sourcesTab, setSourcesTab] = useState<'targets' | 'nodes'>('targets')
  const [pendingTargets, setPendingTargets] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [pendingHistoryDeletes, setPendingHistoryDeletes] = useState(new Set<string>())
  const [selectedEndpoints, setSelectedEndpoints] = useState(new Set<string>())
  const [deleteResult, setDeleteResult] = useState<{
    id: string
    target: RowProbe
    nodeName: string
  } | null>(null)
  const [deletingResult, setDeletingResult] = useState(false)

  const targetError =
    targetStorage.status.state === 'load-error' || targetStorage.status.state === 'save-error'
  const nodeError =
    nodeStorage.status.state === 'load-error' || nodeStorage.status.state === 'save-error'
  const sourceError = targetError ? 'targets' : nodeError ? 'nodes' : undefined

  const { controller } = session
  const xrayTasks = session.active?.owner === 'xray' ? session.operations : []
  const rowTasks = xrayTasks.flatMap((task) => (task.row ? [{ task, row: task.row }] : []))
  const roundTask = xrayTasks.find((task) => !task.row)
  const promptTask = roundTask ?? rowTasks.find(({ task }) => task.warning)?.task
  const cancelling = Boolean(roundTask?.stopping)
  const stopProbe = () => controller.stop('xray', roundTask?.id)
  const [rowUpdates, setRowUpdates] = useState<Partial<Record<string, RowProbeUpdates>>>({})
  const { history, result, setHistory, setResult, replaceXrayRow, replaceSavedGroups, deleted } =
    useProbeRecords()
  const [historyError, setHistoryError] = useState('')
  const [historyStatus, setHistoryStatus] = useState('')
  const [runSummary, setRunSummary] = useState<string | null>(null)
  const [pausable, setPausable] = useState(false)
  const [progressRatio, setProgressRatio] = useState<[number, number] | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState<{ message: string } | null>(null)
  const [runId, setRunId] = useState(0)
  const [live, setLive] = useState<LiveProbeState | null>(null)

  const busy = running || rowTasks.length > 0
  const roundBlocked = busy || otherBusy || !desktop || updating || deletingResult
  const cannotStart =
    roundBlocked ||
    settingsBlocked ||
    targetStorage.blocked ||
    nodeStorage.blocked ||
    !targetsText.trim()
  const replayDeletePending = history !== null && pendingHistoryDeletes.has(history.entry.id)
  const resultId = result?.historyId
  const resultDeletePending = Boolean(resultId && pendingHistoryDeletes.has(resultId))
  const resultBlocked = roundBlocked || resultDeletePending
  const rowsBlocked =
    running ||
    otherBusy ||
    !desktop ||
    updating ||
    settingsBlocked ||
    nodeStorage.blocked ||
    deletingResult ||
    rowTasks.length >= rowLimit
  const currentRowsBlocked =
    rowsBlocked || !result?.historyId || !result.completed || resultDeletePending
  const historyRowsBlocked =
    rowsBlocked || history?.detail.status !== 'completed' || replayDeletePending
  const startLabel = updating ? '组件更新中…' : result ? '开始新测速' : '开始测速'

  function openSourcesSheet(tab?: 'targets' | 'nodes') {
    setPendingTargets(null)
    setSourcesTab(tab ?? sourceError ?? 'targets')
    setSourcesOpen(true)
  }

  function closeSourcesSheet() {
    targetStorage.commit()
    nodeStorage.commit()
    setSourcesOpen(false)
    setPendingTargets(null)
  }

  function setHistoryDeletePending(id: string, pending: boolean) {
    setPendingHistoryDeletes((current) => {
      const next = new Set(current)
      if (pending) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function updateRow(view: string, target: RowProbe, update: RowProbeUpdate) {
    const key = rowProbeKey(target)
    setRowUpdates((previous) => {
      const rows = previous[view]
      return {
        ...previous,
        [view]: { ...rows, [key]: { ...rows?.[key], ...update } },
      }
    })
  }

  function clearRowUpdates(view: string) {
    setRowUpdates(({ [view]: _removed, ...remaining }) => remaining)
  }

  function dismissRowFeedback(view: string | null | undefined, keys: string[]) {
    if (!view) return
    setRowUpdates((previous) => {
      const rows = previous[view]
      if (!rows) return previous
      let changed = false
      const nextRows = { ...rows }
      for (const key of keys) {
        const entry = nextRows[key]
        if (!entry || (!entry.message && !entry.error)) continue
        nextRows[key] = { ...entry, message: undefined, error: false }
        changed = true
      }
      return changed ? { ...previous, [view]: nextRows } : previous
    })
  }

  function toggleFavorite(snapshot: FavoriteRowSnapshot) {
    if (favorites.blocked) return
    if (favorites.endpointSet.has(snapshot.endpoint)) {
      const previous = favorites.entries.find((entry) => entry.endpoint === snapshot.endpoint)
      void favorites.remove([snapshot.endpoint]).then(
        () => {
          const toastId = add({
            title: '已取消收藏',
            description: snapshot.endpoint,
            actionProps: previous
              ? {
                  children: '撤销',
                  'aria-label': `撤销取消收藏 ${snapshot.endpoint}`,
                  onClick: () => {
                    close(toastId)
                    void favorites.upsert([previous]).catch((err: unknown) => {
                      add({
                        title: '撤销失败',
                        description: String(err),
                        type: 'error',
                        priority: 'high',
                      })
                    })
                  },
                }
              : undefined,
          })
        },
        (err: unknown) => {
          add({
            title: '取消收藏失败',
            description: String(err),
            type: 'error',
            priority: 'high',
          })
        },
      )
      return
    }

    void favorites.upsert([snapshotToFavoriteEntry(snapshot)]).then(
      () => {
        add({
          title: '已加入收藏',
          description: snapshot.endpoint,
          type: 'success',
        })
      },
      (err: unknown) => {
        add({
          title: '收藏失败',
          description: String(err),
          type: 'error',
          priority: 'high',
        })
      },
    )
  }

  function batchAddFavorites(snapshots: FavoriteRowSnapshot[]) {
    if (favorites.blocked || snapshots.length === 0) return
    const now = Date.now()
    const newCount = snapshots.filter((item) => !favorites.endpointSet.has(item.endpoint)).length
    void favorites.upsert(snapshots.map((item) => snapshotToFavoriteEntry(item, now))).then(
      () => {
        add({
          title:
            newCount > 0
              ? `已收藏 ${newCount} 个目标`
              : `已更新收藏中的 ${snapshots.length} 个目标`,
          type: 'success',
        })
      },
      (err: unknown) => {
        add({
          title: '收藏失败',
          description: String(err),
          type: 'error',
          priority: 'high',
        })
      },
    )
  }

  function finishOperation(id: string) {
    controller.finish(id)
    setRunSummary(null)
    setLive(null)
    setPausable(false)
    setProgressRatio(null)
  }

  function beginOperation() {
    const id = controller.begin('xray', null, (err) => {
      const message = String(err)
      if (history) setHistoryError(message)
      else setError({ message })
    })
    if (id) onCloseQuickConfig()
    return id
  }

  async function runXrayProbe(
    settings: Record<string, string>,
    action: { kind: 'run'; targets: string } | { kind: 'rerun'; id: string; endpoints: string[] },
  ) {
    const operationId = beginOperation()
    if (!operationId) return
    setHistory(null)
    setPendingTargets(null)
    setProgressRatio(null)
    setError(null)
    setStatus('正在准备 Xray 测速…')
    setRunSummary(formatXraySummary(settings))

    const run = openProbeProgress(session, operationId, {
      labels: xrayStageLabels,
      subscriptionLabel: '目标',
      checkpoint: setPausable,
      status: setStatus,
      ratio: setProgressRatio,
      started: () => {
        if (resultId) clearRowUpdates(resultId)
        if (action.kind === 'run') setRunId((id) => id + 1)
        setSelectedEndpoints(new Set())
        setResult((previous) =>
          action.kind === 'rerun' && previous ? { ...previous, completed: false } : null,
        )
      },
      publish: (value) => setLive(value),
    })

    async function keepCheckpoint() {
      const historyId =
        run.historyId() ?? (run.hasRecord() && action.kind === 'rerun' ? action.id : undefined)
      if (!historyId) return
      const detail = await api.read_probe_history({ id: historyId }).catch((err: unknown) => {
        add({ title: '无法读取检查点，预览未确认', description: String(err), type: 'error' })
        return null
      })
      const groups = detail?.groups ?? run.snapshot()
      setResult((previous) => ({
        groups: detail || groups.length ? groups : (previous?.groups ?? []),
        settings,
        historyId: detail ? historyId : null,
      }))
    }

    try {
      const response =
        action.kind === 'rerun'
          ? await api.rerun_xray_probe({
              operationId,
              id: action.id,
              endpoints: action.endpoints,
              nodes: vlessNodes,
              settings,
              progress: run.progress,
            })
          : await api.run_xray_probe({
              operationId,
              targets: action.targets,
              nodes: vlessNodes,
              settings,
              progress: run.progress,
            })

      if (response === null) {
        await keepCheckpoint()
        setStatus(run.hasRecord() ? xrayStageLabels.paused : '已取消测速')
      } else {
        setResult({
          groups: response.groups,
          historyId: response.id,
          settings,
          completed: true,
        })
        setStatus(xrayStageLabels.completed)
      }
    } catch (err) {
      await keepCheckpoint()
      setError({ message: String(err) })
      setStatus(run.failed() ? xrayStageLabels.failed : '')
    } finally {
      run.close()
      finishOperation(operationId)
    }
  }

  function startXrayProbe(explicitTargets?: string) {
    const activeTargets = explicitTargets ?? targetsText
    if (
      roundBlocked ||
      settingsBlocked ||
      targetStorage.blocked ||
      nodeStorage.blocked ||
      !activeTargets.trim() ||
      controller.busy() ||
      settingsForm.state.isSubmitting
    )
      return

    if (nodeCount === 0) {
      setPendingTargets(activeTargets)
      setSourcesTab('nodes')
      setSourcesOpen(true)
      requestAnimationFrame(() => document.getElementById('xray-vless-nodes')?.focus())
      return
    }

    onCloseQuickConfig()
    void settingsForm.handleSubmit({
      start: async (settings) => {
        closeSourcesSheet()
        await runXrayProbe(settings, { kind: 'run', targets: activeTargets })
      },
      invalid: () => {
        add({ title: 'Xray 参数无效，请修正高亮字段后重试。', type: 'error', priority: 'high' })
        onOpenSettings()
      },
    })
  }

  const startFromHandoff = useRef(startXrayProbe)
  useEffect(() => {
    startFromHandoff.current = startXrayProbe
  })

  useEffect(() => {
    if (!handoffRun) return
    onHandoffHandled()
    startFromHandoff.current(handoffRun.targetsText)
  }, [handoffRun, onHandoffHandled])

  function startBatchRerun(endpoints: string[]) {
    if (
      resultBlocked ||
      nodeStorage.blocked ||
      settingsBlocked ||
      !resultId ||
      !result.completed ||
      endpoints.length === 0 ||
      controller.busy() ||
      settingsForm.state.isSubmitting
    )
      return
    if (nodeCount === 0) {
      setSourcesTab('nodes')
      setSourcesOpen(true)
      requestAnimationFrame(() => document.getElementById('xray-vless-nodes')?.focus())
      return
    }
    onCloseQuickConfig()
    void settingsForm.handleSubmit({
      start: async (settings) => {
        closeSourcesSheet()
        await runXrayProbe(settings, { kind: 'rerun', id: resultId, endpoints })
      },
      invalid: () => {
        add({ title: 'Xray 参数无效，请修正高亮字段后重试。', type: 'error', priority: 'high' })
        onOpenSettings()
      },
    })
  }

  async function resumeHistory(replay: HistoryReplay) {
    if (roundBlocked || replayDeletePending || !canResumeHistory(replay.detail.status)) return
    const operationId = beginOperation()
    if (!operationId) return
    setHistoryError('')
    setProgressRatio(null)
    setHistoryStatus('正在读取测速检查点…')
    const run = openProbeProgress(session, operationId, {
      labels: xrayStageLabels,
      subscriptionLabel: '目标',
      checkpoint: setPausable,
      status: setHistoryStatus,
      ratio: setProgressRatio,
      publish: (value) => setLive(value),
    })
    const { id } = replay.entry
    try {
      await api.resume_probe({ operationId, id, nodes: vlessNodes, progress: run.progress })
    } catch (err) {
      setHistoryError(String(err))
    } finally {
      run.close()
      try {
        const detail = await api.read_probe_history({ id })
        setHistory({ entry: replay.entry, detail })
        if (result?.historyId === id) {
          setResult({
            groups: detail.groups,
            historyId: id,
            settings: detail.settings,
            completed: detail.status === 'completed',
          })
          setStatus(historyStatusLabels[detail.status])
        }
      } catch (err) {
        setHistoryError((message) => message || String(err))
      }
      setHistoryStatus('')
      finishOperation(operationId)
    }
  }

  async function confirmResultDelete() {
    if (
      !deleteResult ||
      roundBlocked ||
      controller.busy() ||
      pendingHistoryDeletes.has(deleteResult.id)
    )
      return
    const { id, target } = deleteResult
    const { node, endpoint } = target
    setDeletingResult(true)
    try {
      const groups = await api.delete_xray_result({ id, node, endpoint })
      replaceSavedGroups(id, groups)
      dismissRowFeedback(id, [rowProbeKey(target)])
      if (
        resultId === id &&
        !groups.some((group) => group.xray.some((row) => row.endpoint === endpoint))
      ) {
        setSelectedEndpoints((current) => {
          if (!current.has(endpoint)) return current
          const next = new Set(current)
          next.delete(endpoint)
          return next
        })
      }
    } catch (err) {
      add({ title: '删除测速结果失败', description: String(err), type: 'error', priority: 'high' })
    } finally {
      setDeletingResult(false)
      setDeleteResult(null)
    }
  }

  function retestRow(target: RowProbe) {
    const savedId = history?.entry.id ?? resultId
    if (
      !savedId ||
      (history ? historyRowsBlocked : currentRowsBlocked) ||
      settingsForm.state.isSubmitting
    )
      return

    void settingsForm.handleSubmit({
      start: (settings) => runRowRetest(target, savedId, settings),
      invalid: () => {
        add({ title: 'Xray 参数无效，请修正高亮字段后重试。', type: 'error', priority: 'high' })
        onOpenSettings()
      },
    })
  }

  async function runRowRetest(target: RowProbe, savedId: string, settings: Record<string, string>) {
    const operationId = controller.begin(
      'xray',
      { target, historyId: savedId },
      (err) => {
        const message = String(err)
        updateRow(savedId, target, { message, error: true })
        add({
          title: '操作失败',
          description: `${target.endpoint}：${message}`,
          type: 'error',
          priority: 'high',
        })
      },
      Number(settings.parallel || defaultXraySettings.parallel),
    )
    if (!operationId) return
    onCloseQuickConfig()
    updateRow(savedId, target, { message: undefined, error: false })
    const progress = session.channel<RowEvent>(operationId, (event) => {
      controller.rowProgress(
        operationId,
        event.kind === 'routeWarning' ? '等待确认网络提示…' : event.message,
      )
    })
    try {
      const response = await api.retest_history_xray({
        operationId,
        request: {
          id: savedId,
          endpoint: target.endpoint,
          node: target.node,
          nodes: vlessNodes,
          settings,
        },
        progress,
      })
      if (response) {
        replaceXrayRow(savedId, target.node, response)
        updateRow(savedId, target, { message: undefined, error: false })
        add({
          title: 'Xray 重测完成',
          description: target.endpoint,
          type: 'success',
        })
      } else {
        add({ title: '已取消重测', description: target.endpoint })
      }
    } catch (err) {
      const message = String(err)
      updateRow(savedId, target, { message, error: true })
      add({
        title: '重测失败',
        description: `${target.endpoint}：${message}`,
        type: 'error',
        priority: 'high',
      })
    } finally {
      controller.finish(operationId)
    }
  }

  const stopLabel = pausable
    ? cancelling
      ? '正在暂停…'
      : '暂停测速'
    : cancelling
      ? '正在取消…'
      : '取消测速'
  function rowControlsFor(id: string | null | undefined) {
    const controls: Record<string, RowProbeControls> = {}
    for (const { task, row } of rowTasks) {
      if (row.historyId !== id) continue
      controls[rowProbeKey(row.target)] = {
        message: task.rowProgress || '正在准备测速…',
        awaitingConfirm: Boolean(task.warning),
        stop: () => controller.stop('xray', task.id),
        stopLabel: task.stopping ? '取消中…' : '取消',
        stopDisabled: task.confirming || task.stopping,
      }
    }
    return Object.keys(controls).length ? controls : undefined
  }

  const viewedId = history?.entry.id ?? resultId
  const backgroundRows = rowTasks.filter(({ row }) => row.historyId !== viewedId)
  const writingIds = new Set(rowTasks.flatMap(({ row }) => (row.historyId ? [row.historyId] : [])))
  const currentLive = history ? undefined : (live ?? undefined)
  const firstRow = rowTasks.values().next().value
  const activeRowStatus =
    rowTasks.length > 1
      ? `正在重测 ${rowTasks.length} 行`
      : firstRow
        ? `${formatRowTaskLabel(firstRow.row.target)} · ${firstRow.task.rowProgress || '正在准备测速…'}`
        : ''
  const footerText =
    activeRowStatus ||
    (history
      ? historyStatus || historyStatusLabels[history.detail.status]
      : status ||
        (!desktop
          ? '请在桌面应用中测速'
          : settingsStatus.state === 'loading'
            ? '正在读取 Xray 参数…'
            : settingsStatus.state === 'load-error'
              ? 'Xray 参数读取失败'
              : '就绪'))

  const footerTone: ProbeBarTone =
    rowTasks.length > 0
      ? 'running'
      : running
        ? progressRatio && progressRatio[1] > 0
          ? 'running'
          : 'preparing'
        : history
          ? history.detail.status === 'completed'
            ? 'completed'
            : history.detail.status === 'failed'
              ? 'failed'
              : 'paused'
          : error
            ? 'failed'
            : result?.completed
              ? 'completed'
              : result
                ? 'paused'
                : 'idle'

  const footerProgress: [number, number] | null =
    rowTasks.length > 0
      ? null
      : running
        ? progressRatio
        : history && canResumeHistory(history.detail.status)
          ? (history.detail.xrayProgress ?? null)
          : null

  const statusBar: ProbeStatusBarConfig = {
    className: 'xray-footer',
    tone: footerTone,
    statusText: footerText,
    progress: footerProgress,
    fallbackBadge: 'Xray 可用性测速',
  }

  const networkPromptOpen = Boolean(promptTask?.warning)
  const bulkBarVisible =
    !history && Boolean(result?.completed) && selectedEndpoints.size > 0 && !busy && !updating
  const canStartPending = Boolean(pendingTargets && !roundBlocked && nodeCount > 0)

  const toolbarActions = (
    <>
      {backgroundRows.length > 0 && (
        <Button
          variant="outline"
          className="xray-background-stop"
          disabled={backgroundRows.every(({ task }) => task.stopping || task.confirming)}
          onClick={() => {
            for (const { task } of backgroundRows) {
              if (!task.confirming) controller.stop('xray', task.id)
            }
          }}
        >
          取消后台重测
        </Button>
      )}
      {!running && !history && (
        <Button
          type="button"
          aria-haspopup="dialog"
          variant="outline"
          className={`xray-sources-trigger ${sourceError ? 'border-destructive/50 text-destructive' : ''}`}
          onClick={() => openSourcesSheet()}
        >
          <span>输入源</span>
          <span className="xray-sources-count font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
            {targetCount}·{nodeCount}
          </span>
        </Button>
      )}
      <ProbeHistory
        kind="xray"
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        disabled={!desktop || running || deletingResult}
        deleteDisabled={busy || otherBusy || deletingResult}
        writingIds={writingIds}
        pendingDeletes={pendingHistoryDeletes}
        onPendingChange={setHistoryDeletePending}
        onView={(replay) => {
          onCloseQuickConfig()
          setHistory(replay)
          setHistoryError('')
          setHistoryStatus('')
        }}
        onDelete={(id) => {
          clearRowUpdates(id)
          deleted(id)
          if (result?.historyId === id) {
            setSelectedEndpoints(new Set())
          }
        }}
      />
      {running ? (
        <Button variant="destructive" disabled={cancelling} onClick={() => stopProbe()}>
          <Square data-icon="inline-start" aria-hidden="true" />
          {stopLabel}
        </Button>
      ) : !history ? (
        <Button
          type="button"
          className="xray-primary-start"
          disabled={cannotStart}
          onClick={() => startXrayProbe()}
        >
          <Play data-icon="inline-start" aria-hidden="true" />
          {startLabel}
        </Button>
      ) : null}
    </>
  )

  return {
    toolbarActions,
    runSummary,
    overlay: sourcesOpen || historyOpen || networkPromptOpen || deleteResult !== null,
    bulkBarVisible,
    inHistoryReplay: history !== null,
    content: (
      <>
        <AlertDialog
          open={deleteResult !== null}
          onOpenChange={(open) => {
            if (!open && !deletingResult) setDeleteResult(null)
          }}
        >
          <AlertDialogContent className="xray-delete-result-dialog">
            <AlertDialogHeader className="xray-delete-result-header">
              <AlertDialogTitle>删除这条测速结果？</AlertDialogTitle>
              <AlertDialogDescription className="xray-delete-result-target wrap-anywhere">
                将从测速历史中移除 {deleteResult?.nodeName} · {deleteResult?.target.endpoint}。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="xray-delete-result-actions">
              <AlertDialogCancel disabled={deletingResult}>取消</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={
                  roundBlocked || !deleteResult || pendingHistoryDeletes.has(deleteResult.id)
                }
                onClick={() => void confirmResultDelete()}
              >
                {deletingResult ? '删除中…' : '删除'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <NetworkPromptDialog
          open={networkPromptOpen}
          message={promptTask?.warning?.message}
          rowLabel={promptTask?.row ? formatRowTaskLabel(promptTask.row.target) : undefined}
          cancelling={Boolean(promptTask?.stopping)}
          confirming={Boolean(promptTask?.confirming)}
          stopLabel={promptTask?.row ? (promptTask.stopping ? '正在取消…' : '取消重测') : stopLabel}
          onStop={() => {
            if (promptTask) controller.stop('xray', promptTask.id)
          }}
          onContinue={() => {
            if (promptTask) void controller.approve('xray', promptTask.id)
          }}
        />

        <Sheet
          open={sourcesOpen}
          onOpenChange={(open) => {
            if (open) setSourcesOpen(true)
            else closeSourcesSheet()
          }}
        >
          <SheetContent keepMounted className="xray-sources-sheet max-w-[min(26rem,90vw)]">
            <SheetHeader className="xray-sources-header">
              <SheetTitle>Xray 测速输入</SheetTitle>
            </SheetHeader>
            <div className="xray-sources-body flex min-h-0 flex-1 flex-col p-4">
              <Tabs
                value={sourcesTab}
                className="xray-sources-tabs flex min-h-0 flex-1 flex-col"
                onValueChange={(value) => {
                  if (value === 'targets' || value === 'nodes') {
                    targetStorage.commit()
                    nodeStorage.commit()
                    setSourcesTab(value)
                    if (value !== 'nodes') setPendingTargets(null)
                  }
                }}
              >
                <TabsList aria-label="输入源类型" className="w-full shrink-0">
                  <TabsTab value="targets" className="flex-1 font-mono">
                    待测目标 ({targetCount})
                  </TabsTab>
                  <TabsTab value="nodes" className="flex-1 font-mono">
                    VLESS 节点 ({nodeCount})
                  </TabsTab>
                </TabsList>

                <TabsPanel
                  value="targets"
                  keepMounted
                  className="xray-targets-section flex min-h-0 flex-1 flex-col gap-2 pt-3"
                >
                  <div className="xray-targets-header flex h-6 shrink-0 items-center justify-between gap-2">
                    <div className="xray-targets-heading flex items-center gap-2">
                      <Label htmlFor="xray-targets" className="text-xs font-medium">
                        待测目标
                      </Label>
                      <span className="xray-targets-count font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                        {targetCount} 条
                      </span>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="destructive-ghost"
                      disabled={targetStorage.blocked || !targetsText}
                      onClick={() => {
                        targetStorage.edit('')
                        targetStorage.commit()
                        document.getElementById('xray-targets')?.focus()
                      }}
                    >
                      清空
                    </Button>
                  </div>
                  <SourceEditor
                    id="xray-targets"
                    ariaLabel="待测目标"
                    placeholder={'104.16.0.1:443#CF节点\nedge.example.com:443#优选域名\nhttps://…'}
                    storage={targetStorage}
                  />
                </TabsPanel>

                <TabsPanel
                  value="nodes"
                  keepMounted
                  className="xray-nodes-section flex min-h-0 flex-1 flex-col gap-2 pt-3"
                >
                  <Label
                    htmlFor="xray-vless-nodes"
                    className="xray-nodes-label flex h-6 shrink-0 items-center justify-between gap-2 text-xs font-medium"
                  >
                    <span>VLESS 节点</span>
                    <span className="xray-node-count font-mono text-[0.6875rem] font-normal text-muted-foreground tabular-nums">
                      {nodeCount} 条启用
                    </span>
                  </Label>
                  <SourceEditor
                    id="xray-vless-nodes"
                    ariaLabel="VLESS 节点"
                    placeholder={'vless://…\n# vless://…（行首 # 临时停用）'}
                    storage={nodeStorage}
                  />
                </TabsPanel>
              </Tabs>
            </div>
            <SheetFooter className="xray-sources-footer">
              {pendingTargets ? (
                <>
                  <Button type="button" variant="outline" onClick={closeSourcesSheet}>
                    取消
                  </Button>
                  <Button
                    type="button"
                    disabled={!canStartPending}
                    onClick={() => {
                      const nextTargets = pendingTargets
                      closeSourcesSheet()
                      startXrayProbe(nextTargets)
                    }}
                  >
                    <Play data-icon="inline-start" aria-hidden="true" />
                    开始 Xray 测速
                  </Button>
                </>
              ) : (
                <>
                  <Button type="button" variant="outline" onClick={closeSourcesSheet}>
                    关闭
                  </Button>
                  <Button type="button" disabled={cannotStart} onClick={() => startXrayProbe()}>
                    <Play data-icon="inline-start" aria-hidden="true" />
                    {startLabel}
                  </Button>
                </>
              )}
            </SheetFooter>
            {sourcesOpen && !networkPromptOpen && (
              <ToastViewport className="absolute right-3 bottom-14" />
            )}
          </SheetContent>
        </Sheet>

        <div className="xray-layout flex h-full min-h-0 flex-col">
          {history && (
            <section
              aria-label="历史回放"
              className="xray-history-replay flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <div className="xray-replay-bar flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
                <div className="xray-replay-meta flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                  <time
                    className="xray-replay-time font-mono tabular-nums"
                    dateTime={new Date(history.entry.startedAt).toISOString()}
                  >
                    {formatHistoryDate(history.entry.startedAt)}
                  </time>
                  {canResumeHistory(history.detail.status) &&
                    !live &&
                    history.detail.xrayProgress && (
                      <span className="xray-replay-progress text-muted-foreground">
                        Xray {history.detail.xrayProgress.join(' / ')}
                      </span>
                    )}
                </div>
                <div className="xray-replay-actions flex items-center gap-2">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={running}
                    onClick={() => setHistory(null)}
                  >
                    返回当前结果
                  </Button>
                  {canResumeHistory(history.detail.status) && (
                    <Button
                      size="xs"
                      disabled={busy || otherBusy || updating || replayDeletePending}
                      onClick={() => void resumeHistory(history)}
                    >
                      继续测速
                    </Button>
                  )}
                </div>
              </div>
              {historyError && (
                <Alert
                  variant="destructive"
                  className="xray-replay-error mx-4 mt-3 w-auto shrink-0"
                >
                  <AlertDescription className="xray-replay-error-message wrap-anywhere">
                    {historyError}
                  </AlertDescription>
                </Alert>
              )}
              <XrayResults
                visible={visible}
                key={history.entry.id}
                groups={history.detail.groups}
                live={live ?? undefined}
                statusBar={statusBar}
                emptyTitle={
                  history.detail.status !== 'completed' ? '暂无已保存的测速结果' : undefined
                }
                actions={
                  history.detail.status === 'completed'
                    ? {
                        disabled: historyRowsBlocked,
                        run: retestRow,
                      }
                    : undefined
                }
                removeRow={
                  desktop && history.detail.status === 'completed'
                    ? {
                        disabled: roundBlocked || replayDeletePending,
                        run: (target, nodeName) =>
                          setDeleteResult({ id: history.entry.id, target, nodeName }),
                      }
                    : undefined
                }
                rowControls={rowControlsFor(history.entry.id)}
                rowUpdates={rowUpdates[history.entry.id]}
                onDismissFeedback={(keys) => dismissRowFeedback(history.entry.id, keys)}
                favorites={
                  history.detail.status === 'archived'
                    ? undefined
                    : {
                        mode: 'toggle',
                        endpoints: favorites.endpointSet,
                        disabled: favorites.blocked,
                        onToggle: toggleFavorite,
                      }
                }
              />
            </section>
          )}

          <div
            hidden={history !== null}
            className="xray-canvas min-h-0 min-w-0 flex-1 flex-col [&:not([hidden])]:flex"
          >
            {error && (
              <Alert
                variant="destructive"
                className="xray-error mx-4 mt-3 max-h-24 w-auto shrink-0 overflow-auto"
              >
                <AlertDescription className="xray-error-message wrap-anywhere">
                  {error.message}
                </AlertDescription>
              </Alert>
            )}
            <XrayResults
              visible={visible && !history}
              key={runId}
              groups={result?.groups}
              live={currentLive}
              statusBar={statusBar}
              actions={
                desktop
                  ? {
                      disabled: currentRowsBlocked,
                      run: retestRow,
                    }
                  : undefined
              }
              removeRow={
                desktop && resultId && result.completed
                  ? {
                      disabled: resultBlocked,
                      run: (target, nodeName) =>
                        setDeleteResult({ id: resultId, target, nodeName }),
                    }
                  : undefined
              }
              rowControls={rowControlsFor(resultId)}
              rowUpdates={resultId ? rowUpdates[resultId] : undefined}
              onDismissFeedback={(keys) => dismissRowFeedback(resultId, keys)}
              favorites={
                !live
                  ? {
                      mode: 'toggle',
                      endpoints: favorites.endpointSet,
                      disabled: favorites.blocked,
                      onToggle: toggleFavorite,
                      onBatchAdd: batchAddFavorites,
                    }
                  : undefined
              }
              selection={
                result?.completed
                  ? {
                      endpoints: selectedEndpoints,
                      disabled: busy || otherBusy || updating,
                      retestDisabled:
                        resultBlocked ||
                        nodeStorage.blocked ||
                        settingsBlocked ||
                        !result.completed,
                      retestBatch: () => startBatchRerun([...selectedEndpoints]),
                      change: (endpoint, checked) => {
                        setSelectedEndpoints((previous) => {
                          const next = new Set(previous)
                          if (checked) next.add(endpoint)
                          else next.delete(endpoint)
                          return next
                        })
                      },
                      replace: (endpoints) => setSelectedEndpoints(new Set(endpoints)),
                    }
                  : undefined
              }
              emptyState={
                !live && !result ? (
                  <Empty className="xray-empty min-h-0 overflow-auto">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <ShieldCheck aria-hidden="true" />
                      </EmptyMedia>
                      <EmptyTitle>
                        {running ? (pausable ? '正在测速' : '正在准备测速') : '暂无 Xray 测速结果'}
                      </EmptyTitle>
                      {running && status ? (
                        <EmptyDescription>{status}</EmptyDescription>
                      ) : !running ? (
                        <EmptyDescription className="xray-empty-counts font-mono tabular-nums">
                          {targetCount} 条待测目标 · {nodeCount} 个 VLESS 节点
                        </EmptyDescription>
                      ) : null}
                    </EmptyHeader>
                    {!running && (
                      <div className="xray-empty-actions flex flex-wrap items-center justify-center gap-2">
                        <Button type="button" variant="outline" onClick={() => openSourcesSheet()}>
                          编辑输入源
                        </Button>
                        <Button
                          type="button"
                          disabled={cannotStart}
                          onClick={() => startXrayProbe()}
                        >
                          <Play data-icon="inline-start" aria-hidden="true" />
                          {startLabel}
                        </Button>
                      </div>
                    )}
                  </Empty>
                ) : undefined
              }
            />
          </div>
        </div>
      </>
    ),
  }
}
