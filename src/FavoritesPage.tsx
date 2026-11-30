import { Toast } from '@base-ui/react/toast'
import { Play, Square, Star } from 'lucide-react'
import { useMemo, useState } from 'react'
import { NetworkPromptDialog } from '@/NetworkPromptDialog'
import type { ProbeBarTone, ProbeStatusBarConfig } from '@/ProbeStatusBar'
import { SourceEditor } from '@/SourceEditor'
import { formatXraySummary } from '@/XrayQuickConfigPopover'
import { XrayResults } from '@/XrayResults'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Label } from '@/components/ui/label'
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { ToastViewport } from '@/components/ui/toast'
import { api } from '@/desktop/api'
import type { ProbeStage, RowEvent } from '@/desktop/contract'
import { openProbeProgress } from '@/probe-progress'
import { rowProbeKey } from '@/result-model'
import type { LiveProbeState, RowProbe, RowProbeUpdate, RowProbeUpdates } from '@/result-model'
import { favoriteEntriesToGroups } from '@/use-favorites'
import type { FavoritesController } from '@/use-favorites'
import type { OperationSession } from '@/use-operation'
import type { useProbeInput } from '@/use-probe-input'
import type { XraySettingsController } from '@/use-xray-settings-form'
import { countActiveNodes } from '@/xray-targets'

function formatRowTaskLabel(target: RowProbe) {
  return `重测 Xray · ${target.endpoint}`
}

const favoriteStageLabels: Record<ProbeStage, string> = {
  checkingNetwork: '正在检查 TUN/VPN 和代理…',
  preparingTask: '正在准备测速任务…',
  cfst: 'CFST 初筛',
  preparingXray: '正在准备 Xray…',
  xray: 'Xray 测速',
  savingResults: '正在保存结果…',
  completed: '测速完成 · 已更新收藏',
  paused: '已停止测速',
  failed: '测速未完成',
}

export function useFavoritesView({
  desktop,
  running,
  otherBusy,
  updating,
  session,
  xraySettings,
  nodeStorage,
  favorites,
  visible,
  onCloseQuickConfig,
  onOpenSettings,
  onGoToXray,
}: {
  desktop: boolean
  running: boolean
  otherBusy: boolean
  updating: boolean
  session: OperationSession
  xraySettings: XraySettingsController
  nodeStorage: ReturnType<typeof useProbeInput>
  favorites: FavoritesController
  visible: boolean
  onCloseQuickConfig: () => void
  onOpenSettings: () => void
  onGoToXray: () => void
}) {
  const { form: settingsForm, status: settingsStatus } = xraySettings
  const settingsBlocked =
    settingsStatus.state === 'loading' || settingsStatus.state === 'load-error'

  const vlessNodes = nodeStorage.value
  const nodeCount = countActiveNodes(vlessNodes)

  const { add, close } = Toast.useToastManager()
  const [nodesOpen, setNodesOpen] = useState(false)
  const [pendingEndpoints, setPendingEndpoints] = useState<string[] | null>(null)
  const [selectedEndpoints, setSelectedEndpoints] = useState(new Set<string>())

  const [rowProgress, setRowProgress] = useState('')
  const [rowUpdates, setRowUpdates] = useState<RowProbeUpdates>({})
  const [runSummary, setRunSummary] = useState<string | null>(null)
  const [progressRatio, setProgressRatio] = useState<[number, number] | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState<{ message: string } | null>(null)
  const [live, setLive] = useState<LiveProbeState | null>(null)
  const { controller } = session
  const task = session.active?.owner === 'favorites' ? session.active : null
  const rowTask = task?.row?.target ?? null
  const warning = task?.warning
  const cancelling = Boolean(task?.stopping)
  const confirming = Boolean(task?.confirming)
  const continueProbe = () => controller.approve('favorites')
  const stopProbe = () => controller.stop('favorites')

  const { groups: favoriteGroups, nodeMeta } = useMemo(
    () => favoriteEntriesToGroups(visible ? favorites.entries : []),
    [favorites.entries, visible],
  )
  const validSelectedEndpoints = useMemo(
    () => new Set([...selectedEndpoints].filter((ep) => favorites.endpointSet.has(ep))),
    [selectedEndpoints, favorites.endpointSet],
  )

  const busy = running || rowTask !== null
  const interactionDisabled = busy || otherBusy || updating
  const cannotStart =
    interactionDisabled ||
    !desktop ||
    settingsBlocked ||
    favorites.blocked ||
    nodeStorage.blocked ||
    favorites.entries.length === 0
  const startLabel = updating ? '组件更新中…' : '开始测速'

  function closeNodesSheet() {
    nodeStorage.commit()
    setNodesOpen(false)
    setPendingEndpoints(null)
  }

  function updateRow(target: RowProbe, update: RowProbeUpdate) {
    const key = rowProbeKey(target)
    setRowUpdates((previous) => ({
      ...previous,
      [key]: { ...previous[key], ...update },
    }))
  }

  function dismissRowFeedback(keys: string[]) {
    setRowUpdates((previous) => {
      let changed = false
      const next = { ...previous }
      for (const key of keys) {
        const entry = next[key]
        if (!entry || (!entry.message && !entry.error)) continue
        next[key] = { ...entry, message: undefined, error: false }
        changed = true
      }
      return changed ? next : previous
    })
  }

  function reportControlError(err: unknown, target: RowProbe | undefined) {
    const message = String(err)
    if (target) {
      updateRow(target, { message, error: true })
      add({
        title: '操作失败',
        description: `${target.endpoint}：${message}`,
        type: 'error',
        priority: 'high',
      })
    } else {
      setError({ message })
    }
  }

  function beginOperation(row?: RowProbe) {
    const id = controller.begin('favorites', row ? { target: row, historyId: null } : null, (err) =>
      reportControlError(err, row),
    )
    if (!id) return null
    if (row) {
      setRowProgress('')
      updateRow(row, { message: undefined, error: false })
    }
    onCloseQuickConfig()
    return id
  }

  function finishOperation(id: string) {
    controller.finish(id)
    setRunSummary(null)
    setLive(null)
    setProgressRatio(null)
  }

  function startXray(endpoints: string[]) {
    if (
      interactionDisabled ||
      !desktop ||
      settingsBlocked ||
      favorites.blocked ||
      nodeStorage.blocked ||
      endpoints.length === 0 ||
      controller.busy() ||
      settingsForm.state.isSubmitting
    ) {
      return
    }
    if (nodeCount === 0) {
      setPendingEndpoints(endpoints)
      setNodesOpen(true)
      requestAnimationFrame(() => {
        document.getElementById('favorites-vless-nodes')?.focus()
      })
      return
    }
    onCloseQuickConfig()
    void settingsForm.handleSubmit({
      start: async (settings) => {
        closeNodesSheet()
        await runFavoritesXray(endpoints, settings)
      },
      invalid: () => {
        add({ title: 'Xray 参数无效，请修正高亮字段后重试。', type: 'error', priority: 'high' })
        onOpenSettings()
      },
    })
  }

  async function runFavoritesXray(endpoints: string[], settings: Record<string, string>) {
    const operationId = beginOperation()
    if (!operationId) return
    setPendingEndpoints(null)
    setRowUpdates({})
    setProgressRatio(null)
    setError(null)
    setStatus('正在准备 Xray 测速…')
    setRunSummary(formatXraySummary(settings))

    const run = openProbeProgress(session, operationId, {
      labels: favoriteStageLabels,
      status: setStatus,
      ratio: setProgressRatio,
      publish: (value) => setLive(value),
    })

    try {
      const response = await favorites.mutate(() =>
        api.run_favorites_xray({
          operationId,
          endpoints,
          nodes: vlessNodes,
          settings,
          progress: run.progress,
        }),
      )
      if (response === null) {
        setStatus('已停止测速')
      } else {
        setSelectedEndpoints(new Set())
        setStatus('Xray 测速完成 · 已更新收藏')
      }
    } catch (err) {
      setError({ message: String(err) })
      setStatus('')
    } finally {
      run.close()
      finishOperation(operationId)
    }
  }

  function retestRow(target: RowProbe) {
    if (
      interactionDisabled ||
      !desktop ||
      favorites.blocked ||
      settingsBlocked ||
      nodeStorage.blocked ||
      controller.busy() ||
      settingsForm.state.isSubmitting
    )
      return

    const meta = nodeMeta.get(target.node)
    if (!meta) return
    void settingsForm.handleSubmit({
      start: async (settings) => {
        await runRowRetest(target, meta.fingerprint, settings)
      },
      invalid: () => {
        add({ title: 'Xray 参数无效，请修正高亮字段后重试。', type: 'error', priority: 'high' })
        onOpenSettings()
      },
    })
  }

  async function runRowRetest(
    target: RowProbe,
    nodeFingerprint: string,
    settings: Record<string, string>,
  ) {
    const operationId = beginOperation(target)
    if (!operationId) return
    const progress = session.channel<RowEvent>(operationId, (event) => {
      setRowProgress(event.kind === 'routeWarning' ? '等待确认网络提示…' : event.message)
    })

    try {
      const response = await favorites.mutate(() =>
        api.retest_favorite({
          operationId,
          request: {
            endpoint: target.endpoint,
            nodeFingerprint,
            nodes: vlessNodes,
            settings,
          },
          progress,
        }),
      )
      if (response === null) {
        updateRow(target, { message: undefined, error: false })
        add({ title: '已停止重测', description: target.endpoint })
        return
      }
      updateRow(target, { message: undefined, error: false })
      add({ title: 'Xray 重测完成', description: target.endpoint, type: 'success' })
    } catch (err) {
      const message = String(err)
      updateRow(target, { message, error: true })
      add({
        title: '重测失败',
        description: `${target.endpoint}：${message}`,
        type: 'error',
        priority: 'high',
      })
    } finally {
      finishOperation(operationId)
    }
  }

  function removeFavoritesWithUndo(endpoints: string[]) {
    if (interactionDisabled || favorites.blocked || endpoints.length === 0) return
    const targetSet = new Set(endpoints)
    const removed = favorites.entries.filter((entry) => targetSet.has(entry.endpoint))
    if (removed.length === 0) return

    setSelectedEndpoints((previous) => {
      const next = new Set(previous)
      for (const endpoint of endpoints) next.delete(endpoint)
      return next
    })

    void favorites.remove(endpoints).then(
      () => {
        const toastId = add({
          title: removed.length === 1 ? '已移除收藏' : `已移除 ${removed.length} 条收藏`,
          description: removed.length === 1 ? removed[0].endpoint : undefined,
          actionProps: {
            children: '撤销',
            'aria-label': '撤销移除收藏',
            onClick: () => {
              close(toastId)
              void favorites.upsert(removed).catch((err: unknown) => {
                add({
                  title: '撤销移除失败',
                  description: String(err),
                  type: 'error',
                  priority: 'high',
                })
              })
            },
          },
        })
      },
      (err: unknown) => {
        add({
          title: '移除收藏失败',
          description: String(err),
          type: 'error',
          priority: 'high',
        })
      },
    )
  }

  const stopLabel = cancelling ? '正在停止…' : '停止测速'
  const rowStopDisabled = !rowProgress || confirming || cancelling
  const rowControls = rowTask
    ? {
        [rowProbeKey(rowTask)]: {
          message: rowProgress || '正在准备测速…',
          awaitingConfirm: Boolean(warning),
          stop: () => stopProbe(),
          stopLabel: '停止',
          stopDisabled: rowStopDisabled,
        },
      }
    : undefined

  const activeRowStatus = rowTask
    ? rowProgress
      ? rowProgress.includes(rowTask.endpoint)
        ? rowProgress
        : `${formatRowTaskLabel(rowTask)} · ${rowProgress}`
      : `${formatRowTaskLabel(rowTask)} · 正在准备测速…`
    : ''
  const footerText =
    activeRowStatus ||
    status ||
    (!desktop
      ? '请在桌面应用中测速'
      : favorites.status.state === 'loading'
        ? favorites.status.message
        : favorites.status.state === 'load-error'
          ? '收藏列表读取失败'
          : settingsStatus.state === 'loading'
            ? '正在读取 Xray 参数…'
            : settingsStatus.state === 'load-error'
              ? 'Xray 参数读取失败'
              : '就绪')

  const footerTone: ProbeBarTone =
    rowTask !== null
      ? 'running'
      : running
        ? progressRatio && progressRatio[1] > 0
          ? 'running'
          : 'preparing'
        : error ||
            favorites.status.state === 'load-error' ||
            favorites.status.state === 'save-error'
          ? 'failed'
          : status === '已停止测速'
            ? 'paused'
            : status.includes('完成')
              ? 'completed'
              : 'idle'

  const footerProgress: [number, number] | null =
    rowTask !== null ? null : running ? progressRatio : null

  const statusBar: ProbeStatusBarConfig = {
    className: 'favorites-footer',
    tone: footerTone,
    statusText: footerText,
    progress: footerProgress,
    fallbackBadge: `共 ${favorites.entries.length} 条收藏`,
  }

  const networkPromptOpen = busy && Boolean(warning)
  const bulkBarVisible = validSelectedEndpoints.size > 0 && !interactionDisabled
  const canStartPendingXray = Boolean(
    pendingEndpoints && !interactionDisabled && !favorites.blocked && nodeCount > 0,
  )

  const toolbarActions = (
    <>
      {!running && (
        <Button
          type="button"
          aria-haspopup="dialog"
          variant="outline"
          className={`favorites-nodes-trigger ${
            nodeStorage.status.state === 'load-error' || nodeStorage.status.state === 'save-error'
              ? 'border-destructive/50 text-destructive'
              : ''
          }`}
          onClick={() => {
            setPendingEndpoints(null)
            setNodesOpen(true)
          }}
        >
          <span>VLESS 节点</span>
          <span className="favorites-nodes-count font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
            {nodeCount}
          </span>
        </Button>
      )}
      {running ? (
        <Button variant="destructive" disabled={cancelling} onClick={() => stopProbe()}>
          <Square data-icon="inline-start" aria-hidden="true" />
          {stopLabel}
        </Button>
      ) : (
        <Button
          type="button"
          className="favorites-primary-start"
          disabled={cannotStart}
          onClick={() => startXray(favorites.entries.map((entry) => entry.endpoint))}
        >
          <Play data-icon="inline-start" aria-hidden="true" />
          {startLabel}
        </Button>
      )}
    </>
  )

  return {
    toolbarActions,
    runSummary,
    overlay: nodesOpen || networkPromptOpen,
    bulkBarVisible,
    content: (
      <>
        <NetworkPromptDialog
          open={networkPromptOpen}
          message={warning?.message}
          rowLabel={rowTask ? formatRowTaskLabel(rowTask) : undefined}
          cancelling={cancelling}
          confirming={confirming}
          stopLabel={stopLabel}
          onStop={() => stopProbe()}
          onContinue={() => void continueProbe()}
        />

        <Sheet
          open={nodesOpen}
          onOpenChange={(open) => {
            if (open) setNodesOpen(true)
            else closeNodesSheet()
          }}
        >
          <SheetContent keepMounted className="favorites-nodes-sheet max-w-[min(26rem,90vw)]">
            <SheetHeader className="favorites-nodes-header">
              <SheetTitle>VLESS 节点</SheetTitle>
            </SheetHeader>
            <div className="favorites-nodes-body flex min-h-0 flex-1 flex-col gap-2 p-4">
              <Label
                htmlFor="favorites-vless-nodes"
                className="favorites-nodes-label flex shrink-0 items-center justify-between gap-2 text-xs font-medium"
              >
                <span>VLESS 节点</span>
                <span className="favorites-node-count font-mono text-[0.6875rem] font-normal text-muted-foreground tabular-nums">
                  {nodeCount} 条启用
                </span>
              </Label>
              <SourceEditor
                id="favorites-vless-nodes"
                ariaLabel="VLESS 节点"
                placeholder={'vless://…\n# vless://…（行首 # 临时停用）'}
                storage={nodeStorage}
              />
            </div>
            <SheetFooter className="favorites-nodes-footer">
              {pendingEndpoints ? (
                <>
                  <Button type="button" variant="outline" onClick={closeNodesSheet}>
                    取消
                  </Button>
                  <Button
                    type="button"
                    disabled={!canStartPendingXray}
                    onClick={() => {
                      const endpoints = pendingEndpoints
                      closeNodesSheet()
                      startXray(endpoints)
                    }}
                  >
                    <Play data-icon="inline-start" aria-hidden="true" />
                    开始 Xray 测速 ({pendingEndpoints.length})
                  </Button>
                </>
              ) : (
                <Button type="button" variant="outline" onClick={closeNodesSheet}>
                  关闭
                </Button>
              )}
            </SheetFooter>
            {nodesOpen && !networkPromptOpen && (
              <ToastViewport className="absolute right-3 bottom-14" />
            )}
          </SheetContent>
        </Sheet>

        <div className="favorites-layout flex h-full min-h-0 flex-col">
          <div className="favorites-canvas min-h-0 min-w-0 flex-1 flex-col flex">
            {(favorites.status.state === 'load-error' ||
              favorites.status.state === 'save-error') && (
              <Alert
                variant="destructive"
                className="favorites-storage-error mx-4 mt-3 flex w-auto shrink-0 items-center justify-between gap-3"
              >
                <AlertDescription className="wrap-anywhere">
                  {favorites.status.message}
                </AlertDescription>
                {favorites.status.state === 'load-error' && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => void favorites.reload().catch(() => {})}
                  >
                    重新读取
                  </Button>
                )}
              </Alert>
            )}
            {error && (
              <Alert
                variant="destructive"
                className="favorites-error mx-4 mt-3 max-h-24 w-auto shrink-0 overflow-auto"
              >
                <AlertDescription className="favorites-error-message wrap-anywhere">
                  {error.message}
                </AlertDescription>
              </Alert>
            )}
            <XrayResults
              visible={visible}
              groups={favoriteGroups}
              live={live ?? undefined}
              statusBar={statusBar}
              actions={desktop ? { disabled: interactionDisabled, run: retestRow } : undefined}
              rowControls={rowControls}
              rowUpdates={rowUpdates}
              onDismissFeedback={dismissRowFeedback}
              selection={
                favorites.entries.length > 0
                  ? {
                      endpoints: validSelectedEndpoints,
                      disabled: interactionDisabled,
                      retestDisabled: interactionDisabled || settingsBlocked || nodeStorage.blocked,
                      retestBatch: () => startXray([...validSelectedEndpoints]),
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
              favorites={{
                mode: 'remove',
                endpoints: favorites.endpointSet,
                disabled: interactionDisabled || favorites.blocked,
                onBatchRemove: removeFavoritesWithUndo,
              }}
              emptyState={
                !live && favorites.entries.length === 0 ? (
                  <Empty className="favorites-empty min-h-0 overflow-auto">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Star aria-hidden="true" />
                      </EmptyMedia>
                      <EmptyTitle>
                        {favorites.status.state === 'loading' ? '正在读取收藏列表' : '暂无收藏目标'}
                      </EmptyTitle>
                    </EmptyHeader>
                    {favorites.status.state !== 'loading' && (
                      <Button type="button" variant="outline" onClick={onGoToXray}>
                        前往 Xray 测速
                      </Button>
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
