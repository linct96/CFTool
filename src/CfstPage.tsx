import { Toast } from '@base-ui/react/toast'
import { Play, Server, Square } from 'lucide-react'
import { useState } from 'react'
import { CfstResults } from '@/CfstResults'
import { CfstSourcesSheet } from '@/CfstSourcesSheet'
import type { CfstPreviewRun } from '@/CfstSourcesSheet'
import { NetworkPromptDialog } from '@/NetworkPromptDialog'
import {
  ProbeHistory,
  canResumeHistory,
  formatHistoryDate,
  historyStatusLabels,
} from '@/ProbeHistory'
import type { HistoryReplay } from '@/ProbeHistory'
import type { ProbeBarTone, ProbeStatusBarConfig } from '@/ProbeStatusBar'
import { formatCfstSummary } from '@/QuickConfigPopover'
import {
  defaultCfstSettings,
  sameCfstCandidateInput,
  toCfstCandidateInput,
  toProbeSettings,
} from '@/cfst-settings-schema'
import type { CfstSettingsDraft } from '@/cfst-settings-schema'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { api } from '@/desktop/api'
import type { ProbeStage, RowEvent } from '@/desktop/contract'
import { summarizeIpList } from '@/ip-library'
import { openProbeProgress } from '@/probe-progress'
import type { LiveProbeState } from '@/result-model'
import type { RowFeedbackItem } from '@/results-shared'
import type { CfstSettingsController } from '@/use-cfst-settings-form'
import type { OperationSession } from '@/use-operation'
import type { useCfstInputGroups } from '@/use-probe-input'
import { useProbeRecords } from '@/use-probe-records'

const sourceSettingFields = [
  { name: 'candidateLimit', inputId: 'cfst-candidateLimit' },
  { name: 'fallbackPort', inputId: 'cfst-fallbackPort' },
] as const

const cfstStageLabels: Record<ProbeStage, string> = {
  checkingNetwork: '正在检查 TUN/VPN 和代理…',
  preparingTask: '正在准备初筛任务…',
  cfst: 'CFST 初筛',
  preparingXray: '正在准备 Xray…',
  xray: 'Xray 测速',
  savingResults: '正在保存初筛结果…',
  completed: '初筛完成 · 已保存历史',
  paused: '已暂停 · 可从历史继续',
  failed: '未完成 · 可从历史继续',
}

export function useCfstView({
  desktop,
  running,
  otherBusy,
  updating,
  session,
  cfstSettings,
  ipStorage,
  visible,
  onCloseQuickConfig,
  onOpenSettings,
  xrayTargetsBlocked,
  onSendToXray,
}: {
  desktop: boolean
  running: boolean
  otherBusy: boolean
  updating: boolean
  session: OperationSession
  cfstSettings: CfstSettingsController
  ipStorage: ReturnType<typeof useCfstInputGroups>
  visible: boolean
  onCloseQuickConfig: () => void
  onOpenSettings: () => void
  xrayTargetsBlocked: boolean
  onSendToXray: (entries: string[], autoStart: boolean) => void
}) {
  const { form: settingsForm, status: settingsStatus } = cfstSettings
  const settingsBlocked =
    settingsStatus.state === 'loading' || settingsStatus.state === 'load-error'

  const ipList = ipStorage.value
  const ipSummary = summarizeIpList(ipList)
  const ipCount = ipSummary.total
  const ipError = ipStorage.status.state === 'load-error' || ipStorage.status.state === 'save-error'

  const { add } = Toast.useToastManager()
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [pendingHistoryDeletes, setPendingHistoryDeletes] = useState(new Set<string>())
  const [selectedRowKeys, setSelectedRowKeys] = useState(new Set<string>())
  const [replaySelectedRowKeys, setReplaySelectedRowKeys] = useState(new Set<string>())

  const { controller } = session
  const task = session.active?.owner === 'cfst' ? session.active : null
  const warning = task?.warning
  const cancelling = Boolean(task?.stopping)
  const confirming = Boolean(task?.confirming)
  const continueProbe = () => controller.approve('cfst')
  const stopProbe = () => controller.stop('cfst')

  const { history, result, setHistory, setResult, replaceSavedGroups, deleted } = useProbeRecords()
  const [rowRetest, setRowRetest] = useState<{
    id: string
    endpoint: string
    download: boolean
  } | null>(null)
  const [rowFeedback, setRowFeedback] = useState<{
    id: string
    item: RowFeedbackItem
  } | null>(null)
  const [historyError, setHistoryError] = useState('')
  const [historyStatus, setHistoryStatus] = useState('')
  const [runSummary, setRunSummary] = useState<string | null>(null)
  const [pausable, setPausable] = useState(false)
  const [progressRatio, setProgressRatio] = useState<[number, number] | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState<{ message: string } | null>(null)
  const [runId, setRunId] = useState(0)
  const [live, setLive] = useState<(LiveProbeState & { download: boolean }) | null>(null)

  const roundBlocked = running || otherBusy || !desktop || updating
  const cannotStart = roundBlocked || settingsBlocked || ipStorage.blocked || !ipList.trim()
  const replayDeletePending = history !== null && pendingHistoryDeletes.has(history.entry.id)
  const handoffBlocked = otherBusy || updating || xrayTargetsBlocked
  const startLabel = updating ? '组件更新中…' : result ? '开始新初筛' : '开始初筛'

  function closeSourcesSheet() {
    ipStorage.commit()
    setSourcesOpen(false)
  }

  function setHistoryDeletePending(id: string, pending: boolean) {
    setPendingHistoryDeletes((current) => {
      const next = new Set(current)
      if (pending) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function finishOperation(id: string) {
    controller.finish(id)
    setRunSummary(null)
    setLive(null)
    setPausable(false)
    setProgressRatio(null)
  }

  function startProbe(preview?: CfstPreviewRun) {
    if (cannotStart || controller.busy() || settingsForm.state.isSubmitting) return
    onCloseQuickConfig()
    void settingsForm.handleSubmit({
      start: async (values) => {
        closeSourcesSheet()
        await runCfstProbe(values, preview)
      },
      invalid: () => {
        const invalidSourceField = sourceSettingFields.find(
          ({ name }) => settingsForm.getFieldMeta(name)?.isValid === false,
        )
        if (invalidSourceField) {
          setAdvancedOpen(true)
          setSourcesOpen(true)
          requestAnimationFrame(() => {
            document.getElementById(invalidSourceField.inputId)?.focus()
          })
          return
        }
        closeSourcesSheet()
        add({ title: 'CFST 参数无效，请修正高亮字段后重试。', type: 'error', priority: 'high' })
        onOpenSettings()
      },
    })
  }

  async function runCfstProbe(values: CfstSettingsDraft, preview?: CfstPreviewRun) {
    const input = toCfstCandidateInput(ipList, values)
    if (!input) return
    const settings = toProbeSettings(values)
    const operationId = controller.begin('cfst', null, (err) => setError({ message: String(err) }))
    if (!operationId) return
    preview?.consume()
    onCloseQuickConfig()
    setHistory(null)
    setProgressRatio(null)
    setStatus('正在准备 CFST 初筛…')
    setRunSummary(formatCfstSummary({ ...values, n: values.n ?? defaultCfstSettings.n }))
    setError(null)

    const download = settings.download === 'yes'
    const run = openProbeProgress(session, operationId, {
      labels: cfstStageLabels,
      subscriptionLabel: ' IP ',
      checkpoint: setPausable,
      status: setStatus,
      ratio: setProgressRatio,
      started: () => {
        setRunId((id) => id + 1)
        setSelectedRowKeys(new Set())
        setResult(null)
      },
      publish: (value) => setLive({ ...value, download }),
    })

    async function keepCheckpoint() {
      const historyId = run.historyId()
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
      const response = await api.run_probe({
        operationId,
        request: { ...input, settings },
        previewId: preview && sameCfstCandidateInput(preview.input, input) ? preview.id : undefined,
        progress: run.progress,
      })
      if (response === null) {
        await keepCheckpoint()
        setStatus(run.hasRecord() ? cfstStageLabels.paused : '已取消初筛')
      } else {
        setResult({
          groups: response.groups,
          historyId: response.id,
          settings,
          completed: true,
        })
        setStatus(cfstStageLabels.completed)
      }
    } catch (err) {
      await keepCheckpoint()
      setError({ message: String(err) })
      setStatus(run.failed() ? cfstStageLabels.failed : '')
    } finally {
      run.close()
      finishOperation(operationId)
    }
  }

  async function resumeHistory(replay: HistoryReplay) {
    if (
      !desktop ||
      running ||
      otherBusy ||
      updating ||
      replayDeletePending ||
      !canResumeHistory(replay.detail.status)
    )
      return
    const operationId = controller.begin('cfst', null, (err) => setHistoryError(String(err)))
    if (!operationId) return
    onCloseQuickConfig()
    setHistoryError('')
    setProgressRatio(null)
    setHistoryStatus('正在读取初筛检查点…')
    const run = openProbeProgress(session, operationId, {
      labels: cfstStageLabels,
      subscriptionLabel: ' IP ',
      checkpoint: setPausable,
      status: setHistoryStatus,
      ratio: setProgressRatio,
      publish: (value) => setLive({ ...value, download: replay.detail.download }),
    })
    const { id } = replay.entry
    try {
      await api.resume_probe({ operationId, id, nodes: '', progress: run.progress })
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

  async function retestRow(id: string, endpoint: string, download: boolean) {
    if (roundBlocked || pendingHistoryDeletes.has(id)) return
    const label = download ? '重测下载' : '重测延迟'

    function report(title: string, message: string, isError = false) {
      setRowFeedback({ id, item: { key: endpoint, message, error: isError } })
      add({
        title,
        description: `${endpoint}：${message}`,
        type: isError ? 'error' : undefined,
      })
    }

    const operationId = controller.begin('cfst', null, (err) =>
      report('操作失败', String(err), true),
    )
    if (!operationId) return
    onCloseQuickConfig()
    setRowFeedback(null)
    setRowRetest({ id, endpoint, download })
    const progress = session.channel<RowEvent>(operationId, (event) => {
      controller.rowProgress(
        operationId,
        event.kind === 'routeWarning' ? '等待确认网络提示…' : event.message,
      )
    })
    try {
      const response = await api.retest_history_cfst({
        operationId,
        id,
        endpoint,
        download,
        progress,
      })
      if (response?.groups) {
        replaceSavedGroups(id, response.groups)
        setRowFeedback(null)
        add({ title: `${label}完成`, description: endpoint, type: 'success' })
      } else if (response) {
        report(
          `${label}未通过`,
          download ? '未测得有效下载速度，原成绩未变。' : 'CFST 未返回合格结果，原成绩未变。',
        )
      } else {
        report('已取消重测', '已保留上次成绩。')
      }
    } catch (err) {
      report(`${label}失败`, String(err), true)
    } finally {
      setRowRetest(null)
      controller.finish(operationId)
    }
  }

  function retestFor(id: string | null | undefined, completed: boolean | undefined) {
    if (!id || !completed) return undefined
    return {
      disabled: roundBlocked || pendingHistoryDeletes.has(id),
      run: (endpoint: string, download: boolean) => void retestRow(id, endpoint, download),
      active:
        rowRetest?.id === id
          ? {
              endpoint: rowRetest.endpoint,
              download: rowRetest.download,
              cancelling,
              confirming,
              warning: Boolean(warning),
              stop: stopProbe,
            }
          : undefined,
      feedback: rowFeedback?.id === id ? rowFeedback.item : undefined,
    }
  }

  const stopLabel = cancelling
    ? pausable
      ? '正在暂停…'
      : '正在取消…'
    : rowRetest
      ? '取消重测'
      : pausable
        ? '暂停初筛'
        : '取消初筛'
  const currentLive = history ? undefined : (live ?? undefined)
  const footerText = rowRetest
    ? `${rowRetest.endpoint} · ${task?.rowProgress || '正在检查网络…'}`
    : history
      ? historyStatus || historyStatusLabels[history.detail.status]
      : status ||
        (!desktop
          ? '请在桌面应用中测速'
          : settingsStatus.state === 'loading'
            ? '正在读取 CFST 参数…'
            : settingsStatus.state === 'load-error'
              ? 'CFST 参数读取失败'
              : '就绪')

  const footerTone: ProbeBarTone = rowRetest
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

  const footerProgress: [number, number] | null = rowRetest
    ? null
    : running
      ? progressRatio
      : history && canResumeHistory(history.detail.status)
        ? history.detail.cfstProgress
        : null

  const statusBar: ProbeStatusBarConfig = {
    className: 'cfst-footer',
    tone: footerTone,
    statusText: footerText,
    progress: footerProgress,
    fallbackBadge: 'CFST 初筛',
  }

  const networkPromptOpen = running && Boolean(warning)
  const bulkBarVisible = history
    ? replaySelectedRowKeys.size > 0 && !running && !updating
    : selectedRowKeys.size > 0 && !running && !updating

  function handleSend(entries: string[], autoStart: boolean) {
    if (entries.length === 0 || handoffBlocked) return
    onSendToXray(entries, autoStart)
  }

  const toolbarActions = (
    <>
      {!running && !history && (
        <Button
          type="button"
          aria-haspopup="dialog"
          variant="outline"
          className={`cfst-sources-trigger ${ipError ? 'border-destructive/50 text-destructive' : ''}`}
          onClick={() => setSourcesOpen(true)}
        >
          <span className="cfst-sources-label">自定义列表</span>
          <span className="cfst-sources-count font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
            {ipCount}
          </span>
        </Button>
      )}
      <ProbeHistory
        kind="cfst"
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        disabled={!desktop || running}
        deleteDisabled={running || otherBusy}
        pendingDeletes={pendingHistoryDeletes}
        onPendingChange={setHistoryDeletePending}
        onView={(replay) => {
          onCloseQuickConfig()
          setHistory(replay)
          setReplaySelectedRowKeys(new Set())
          setHistoryError('')
          setHistoryStatus('')
        }}
        onDelete={(id) => {
          deleted(id)
          if (result?.historyId === id) {
            setSelectedRowKeys(new Set())
          }
        }}
      />
      {running ? (
        <Button variant="destructive" disabled={cancelling || confirming} onClick={stopProbe}>
          <Square data-icon="inline-start" aria-hidden="true" />
          {stopLabel}
        </Button>
      ) : !history ? (
        <Button
          type="button"
          className="cfst-primary-start"
          disabled={cannotStart}
          onClick={() => startProbe()}
        >
          <Play data-icon="inline-start" aria-hidden="true" />
          {startLabel}
        </Button>
      ) : null}
    </>
  )

  return {
    toolbarActions,
    runSummary: rowRetest
      ? `${rowRetest.download ? '重测下载' : '重测延迟'} · ${rowRetest.endpoint}`
      : runSummary,
    overlay: sourcesOpen || historyOpen || networkPromptOpen,
    bulkBarVisible,
    inHistoryReplay: history !== null,
    content: (
      <>
        <NetworkPromptDialog
          open={networkPromptOpen}
          message={warning?.message}
          rowLabel={rowRetest?.endpoint}
          cancelling={cancelling}
          confirming={confirming}
          stopLabel={stopLabel}
          onStop={() => stopProbe()}
          onContinue={() => void continueProbe()}
        />

        <CfstSourcesSheet
          open={sourcesOpen}
          onOpenChange={(open) => {
            if (open) setSourcesOpen(true)
            else closeSourcesSheet()
          }}
          advancedOpen={advancedOpen}
          onAdvancedOpenChange={setAdvancedOpen}
          desktop={desktop}
          settingsForm={settingsForm}
          settingsBlocked={settingsBlocked}
          ipStorage={ipStorage}
          ipSummary={ipSummary}
          cannotStart={cannotStart}
          cannotCheck={roundBlocked || settingsBlocked || ipStorage.blocked || !ipList.trim()}
          startLabel={startLabel}
          networkPromptOpen={networkPromptOpen}
          onStartProbe={startProbe}
        />

        <div className="cfst-layout flex h-full min-h-0 flex-col">
          {history && (
            <section
              aria-label="历史回放"
              className="cfst-history-replay flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <div className="cfst-replay-bar flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
                <div className="cfst-replay-meta flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                  <time
                    className="cfst-replay-time font-mono tabular-nums"
                    dateTime={new Date(history.entry.startedAt).toISOString()}
                  >
                    {formatHistoryDate(history.entry.startedAt)}
                  </time>
                  {canResumeHistory(history.detail.status) && !live && (
                    <span className="cfst-replay-progress text-muted-foreground">
                      CFST {history.detail.cfstProgress.join(' / ')}
                    </span>
                  )}
                </div>
                <div className="cfst-replay-actions flex items-center gap-2">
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
                      disabled={running || otherBusy || updating || replayDeletePending}
                      onClick={() => void resumeHistory(history)}
                    >
                      继续初筛
                    </Button>
                  )}
                </div>
              </div>
              {historyError && (
                <Alert
                  variant="destructive"
                  className="cfst-replay-error mx-4 mt-3 w-auto shrink-0"
                >
                  <AlertDescription className="cfst-replay-error-message wrap-anywhere">
                    {historyError}
                  </AlertDescription>
                </Alert>
              )}
              <CfstResults
                visible={visible}
                key={history.entry.id}
                groups={history.detail.groups}
                live={live ?? undefined}
                showDownload={history.detail.download}
                retest={retestFor(history.entry.id, history.detail.status === 'completed')}
                statusBar={statusBar}
                emptyTitle={
                  history.detail.status !== 'completed' ? '暂无已保存的初筛结果' : undefined
                }
                selection={{
                  rowKeys: replaySelectedRowKeys,
                  disabled: running || updating,
                  handoffDisabled: handoffBlocked,
                  onSendToXray: handleSend,
                  change: (key, checked) => {
                    setReplaySelectedRowKeys((previous) => {
                      const next = new Set(previous)
                      if (checked) next.add(key)
                      else next.delete(key)
                      return next
                    })
                  },
                  replace: (keys) => setReplaySelectedRowKeys(new Set(keys)),
                }}
              />
            </section>
          )}

          <div
            hidden={history !== null}
            className="cfst-canvas min-h-0 min-w-0 flex-1 flex-col [&:not([hidden])]:flex"
          >
            {error && (
              <Alert
                variant="destructive"
                className="cfst-error mx-4 mt-3 max-h-24 w-auto shrink-0 overflow-auto"
              >
                <AlertDescription className="cfst-error-message wrap-anywhere">
                  {error.message}
                </AlertDescription>
              </Alert>
            )}
            <CfstResults
              visible={visible && !history}
              key={runId}
              groups={result?.groups}
              live={currentLive}
              showDownload={currentLive?.download ?? result?.settings.download === 'yes'}
              retest={retestFor(result?.historyId, result?.completed)}
              statusBar={statusBar}
              selection={{
                rowKeys: selectedRowKeys,
                disabled: running || updating,
                handoffDisabled: handoffBlocked,
                onSendToXray: handleSend,
                change: (key, checked) => {
                  setSelectedRowKeys((previous) => {
                    const next = new Set(previous)
                    if (checked) next.add(key)
                    else next.delete(key)
                    return next
                  })
                },
                replace: (keys) => setSelectedRowKeys(new Set(keys)),
              }}
              emptyState={
                !live && !result ? (
                  <Empty className="cfst-empty min-h-0 overflow-auto">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Server aria-hidden="true" />
                      </EmptyMedia>
                      <EmptyTitle>
                        {running ? (pausable ? '正在初筛' : '正在准备初筛') : '暂无初筛结果'}
                      </EmptyTitle>
                      {running && status ? (
                        <EmptyDescription>{status}</EmptyDescription>
                      ) : !running ? (
                        <EmptyDescription className="cfst-empty-counts">
                          {ipCount
                            ? `${ipCount} 条候选记录`
                            : '从 IP 库导入，或填写 IP、网段和订阅链接。'}
                        </EmptyDescription>
                      ) : null}
                    </EmptyHeader>
                    {!running && (
                      <div className="cfst-empty-actions flex flex-wrap items-center justify-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => setSourcesOpen(true)}
                        >
                          自定义列表
                        </Button>
                        <Button type="button" disabled={cannotStart} onClick={() => startProbe()}>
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
