import { Toast } from '@base-ui/react/toast'
import { useStore } from '@tanstack/react-form'
import { ChevronDown, Download, Play } from 'lucide-react'
import { useRef, useState } from 'react'
import { CfstCandidateReport } from '@/CfstCandidateReport'
import { CfstInputGroupControls } from '@/CfstInputGroupControls'
import {
  candidateLimitBounds,
  fallbackPortBounds,
  sameCfstCandidateInput,
  toCfstCandidateInput,
} from '@/cfst-settings-schema'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { InputNumber } from '@/components/ui/input-number'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { ToastViewport } from '@/components/ui/toast'
import { api } from '@/desktop/api'
import type { CfstCandidateInput, CfstCandidatePreview } from '@/desktop/contract'
import {
  appendIpEntries,
  countCoveredIps,
  fetchIpLibrary,
  ipLibraries,
  parseCidrLibrary,
} from '@/ip-library'
import type { IpListSummary } from '@/ip-library'
import type { CfstSettingsForm } from '@/use-cfst-settings-form'
import type { useCfstInputGroups } from '@/use-probe-input'

type IpLibrarySource = (typeof ipLibraries)[number]
type PortStrategy = 'https' | 'http' | 'fixed'
type ImportStatus = {
  tone: 'neutral' | 'ok' | 'warn' | 'error'
  message: string
}

export type CfstPreviewRun = { input: CfstCandidateInput; id: string; consume: () => void }

type CandidateCheckSnapshot = {
  groupId: string
  input: CfstCandidateInput
} & ({ result: CfstCandidatePreview; error?: never } | { error: string; result?: never })

const libraryGroups = [
  {
    label: '精选 IP',
    items: ipLibraries.filter((library) => library.format === 'ip'),
  },
  {
    label: 'IPv4 网段',
    items: ipLibraries.filter(
      (library) => library.format === 'cidr' && !library.name.includes('v6'),
    ),
  },
  {
    label: 'IPv6 网段',
    items: ipLibraries.filter(
      (library) => library.format === 'cidr' && library.name.includes('v6'),
    ),
  },
] as const

const limitPresets = [64, 256, 512, 1024] as const
const fixedPortPresets = [443, 8443, 2053, 80] as const

const portModeOptions = [
  { value: 'https', label: '随机 HTTPS' },
  { value: 'http', label: '随机 HTTP' },
  { value: 'fixed', label: '固定端口' },
] as const

const cloudflarePortPools = {
  https: [443, 2053, 2083, 2087, 2096, 8443],
  http: [80, 2052, 2082, 2086, 2095, 8080, 8880],
} as const

const summaryBadgeClass =
  'inline-flex h-4.5 items-center rounded-sm border border-border bg-muted px-1.5 font-mono text-[0.6875rem] text-muted-foreground tabular-nums'

const errorBadgeClass =
  'inline-flex h-4.5 items-center rounded-sm border border-destructive/30 bg-destructive/10 px-1.5 font-mono text-[0.6875rem] text-destructive tabular-nums'

const presetChipBaseClass =
  'h-5.5 rounded-sm border px-2 font-mono text-[0.6875rem] tabular-nums transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-50'

function isLibraryImportDisabled(library: IpLibrarySource, desktop: boolean) {
  return !desktop && library.format === 'ip'
}

async function resolveIpLibraryEntries(library: IpLibrarySource) {
  const body = await fetchIpLibrary(library)
  return library.format === 'cidr'
    ? parseCidrLibrary(body)
    : await api.import_ip_subscription({ body })
}

function formatFixedPortValue(value: number | null) {
  return value === null || Number.isNaN(value) ? null : value
}

function isValidFixedPort(value: number | null): value is number {
  return (
    value !== null &&
    Number.isInteger(value) &&
    value >= fallbackPortBounds.min &&
    value <= fallbackPortBounds.max
  )
}

export function CfstSourcesSheet({
  open,
  onOpenChange,
  advancedOpen,
  onAdvancedOpenChange,
  desktop,
  settingsForm,
  settingsBlocked,
  ipStorage,
  ipSummary,
  cannotStart,
  cannotCheck,
  startLabel,
  networkPromptOpen,
  onStartProbe,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  advancedOpen: boolean
  onAdvancedOpenChange: (open: boolean) => void
  desktop: boolean
  settingsForm: CfstSettingsForm
  settingsBlocked: boolean
  ipStorage: ReturnType<typeof useCfstInputGroups>
  ipSummary: IpListSummary
  cannotStart: boolean
  cannotCheck: boolean
  startLabel: string
  networkPromptOpen: boolean
  onStartProbe: (preview?: CfstPreviewRun) => void
}) {
  const { add, close } = Toast.useToastManager()
  const [libraryPopoverOpen, setLibraryPopoverOpen] = useState(false)
  const [importPending, setImportPending] = useState(false)
  const [importStatus, setImportStatus] = useState<ImportStatus | null>(null)
  const [checking, setChecking] = useState(false)
  const [candidateCheck, setCandidateCheck] = useState<CandidateCheckSnapshot | null>(null)
  const lastFixedPortRef = useRef(443)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const candidateLimit = useStore(settingsForm.store, (state) => state.values.candidateLimit)
  const fallbackPort = useStore(settingsForm.store, (state) => state.values.fallbackPort)
  const portProtocol = useStore(settingsForm.store, (state) => state.values.portProtocol)
  const submissionAttempts = useStore(settingsForm.store, (state) => state.submissionAttempts)
  const candidateLimitMeta = useStore(settingsForm.store, (state) => state.fieldMeta.candidateLimit)
  const fallbackPortMeta = useStore(settingsForm.store, (state) => state.fieldMeta.fallbackPort)

  const input = toCfstCandidateInput(ipStorage.value, {
    candidateLimit,
    fallbackPort,
    portProtocol,
  })
  const currentCheck =
    candidateCheck &&
    candidateCheck.groupId === ipStorage.active.id &&
    input &&
    sameCfstCandidateInput(candidateCheck.input, input)
      ? candidateCheck
      : null
  const preview = currentCheck?.result
  const checkBlocked = cannotCheck || !input || checking || importPending

  const portStrategy: PortStrategy = fallbackPort === null ? portProtocol : 'fixed'

  const candidateLimitInvalid =
    candidateLimitMeta?.isValid === false &&
    (candidateLimitMeta.isBlurred || submissionAttempts > 0)
  const fallbackPortInvalid =
    portStrategy === 'fixed' &&
    fallbackPortMeta?.isValid === false &&
    (fallbackPortMeta.isBlurred || submissionAttempts > 0)
  const hasAdvancedError = candidateLimitInvalid || fallbackPortInvalid

  const storageError =
    ipStorage.status.state === 'load-error' || ipStorage.status.state === 'save-error'

  const limitSummaryText = candidateLimitInvalid
    ? '上限无效'
    : `${candidateLimit !== null && !Number.isNaN(candidateLimit) ? candidateLimit : '—'} 上限`

  const portSummaryText =
    portStrategy === 'fixed'
      ? fallbackPortInvalid || !isValidFixedPort(fallbackPort)
        ? '端口无效'
        : `固定 ${fallbackPort}`
      : portStrategy === 'http'
        ? '随机 HTTP'
        : '随机 HTTPS'

  async function checkCandidates() {
    if (checkBlocked) return
    const snapshot = { groupId: ipStorage.active.id, input }
    setChecking(true)
    setCandidateCheck(null)
    onAdvancedOpenChange(false)
    try {
      setCandidateCheck({ ...snapshot, result: await api.check_cfst_candidates(input) })
    } catch (error) {
      setCandidateCheck({ ...snapshot, error: String(error) })
    } finally {
      setChecking(false)
    }
  }

  function selectSourceLine(line: number) {
    const textarea = textareaRef.current
    if (!textarea) return
    const lines = textarea.value.split('\n')
    if (line < 1 || line > lines.length) return
    const selected = lines[line - 1]
    const start = lines.slice(0, line - 1).reduce((length, text) => length + text.length + 1, 0)
    textarea.focus()
    textarea.setSelectionRange(start, start + selected.length)
    textarea.scrollTop =
      (line - 1) * Number.parseFloat(getComputedStyle(textarea).lineHeight) -
      textarea.clientHeight / 2
  }

  function importIpEntries(entries: string[]) {
    let added: string[] = []
    ipStorage.edit((value) => {
      const next = appendIpEntries(value, entries)
      if (next !== value) added = next.slice(value.length).trim().split('\n')
      return next
    })
    ipStorage.commit()
    return added
  }

  async function handleImportLibrary(library: IpLibrarySource) {
    if (ipStorage.blocked || importPending || isLibraryImportDisabled(library, desktop)) return
    setLibraryPopoverOpen(false)
    setImportPending(true)
    setImportStatus({ tone: 'neutral', message: '正在读取 IP 库…' })
    try {
      const entries = await resolveIpLibraryEntries(library)
      if (entries.length > 0) {
        const added = importIpEntries(entries)
        setImportStatus(
          added.length > 0
            ? {
                tone: 'ok',
                message: `已导入 ${added.length} 条 · 覆盖 ${countCoveredIps(added).toLocaleString('zh-CN')} 个 IP`,
              }
            : { tone: 'warn', message: '没有新增条目' },
        )
      } else {
        setImportStatus({ tone: 'warn', message: '未找到有效条目' })
      }
    } catch (err) {
      setImportStatus({
        tone: 'error',
        message: typeof err === 'string' ? err : '读取失败，请检查网络后重试',
      })
    } finally {
      setImportPending(false)
    }
  }

  function handleClearIpList() {
    const previous = ipStorage.value
    if (ipStorage.blocked || importPending || !previous) return
    ipStorage.edit('')
    ipStorage.commit()
    setImportStatus(null)
    textareaRef.current?.focus()
    const toastId = add({
      title: '已清空 IP 列表',
      actionProps: {
        children: '撤销',
        'aria-label': '撤销清空 IP 列表',
        onClick: () => {
          close(toastId)
          ipStorage.edit((value) => value || previous)
          ipStorage.commit()
        },
      },
    })
  }

  function handlePortStrategyChange(nextMode: PortStrategy) {
    if (settingsBlocked) return
    if (nextMode === 'fixed') {
      settingsForm.setFieldValue('fallbackPort', lastFixedPortRef.current)
      return
    }
    if (isValidFixedPort(fallbackPort)) {
      lastFixedPortRef.current = fallbackPort
    }
    settingsForm.setFieldValue('fallbackPort', null)
    settingsForm.setFieldValue('portProtocol', nextMode)
  }

  const footerFeedback = storageError
    ? { message: ipStorage.status.message, className: 'text-destructive' }
    : importStatus
      ? {
          message: importStatus.message,
          className:
            importStatus.tone === 'ok'
              ? 'text-status-ok'
              : importStatus.tone === 'warn'
                ? 'text-status-warn'
                : importStatus.tone === 'error'
                  ? 'text-destructive'
                  : 'text-muted-foreground',
        }
      : { message: ipStorage.status.message, className: 'text-muted-foreground' }

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setLibraryPopoverOpen(false)
        onOpenChange(nextOpen)
      }}
    >
      <SheetContent keepMounted className="cfst-sources-sheet max-w-[min(26rem,90vw)]">
        <SheetHeader className="cfst-sources-header">
          <SheetTitle>自定义列表</SheetTitle>
        </SheetHeader>

        <div className="cfst-sources-body flex min-h-0 flex-1 flex-col gap-2.5 p-3.5">
          <CfstInputGroupControls
            storage={ipStorage}
            disabled={ipStorage.blocked || importPending}
            onGroupChange={() => setImportStatus(null)}
          />
          {/* Unified Editor Card */}
          <div
            className={`cfst-editor-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border bg-background transition-colors focus-within:border-ring ${
              storageError ? 'border-destructive/50' : 'border-border'
            }`}
          >
            <div className="cfst-editor-toolbar flex shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar px-2.5 py-1.5">
              <div
                className="cfst-editor-counts flex min-w-0 flex-1 flex-wrap items-center gap-1"
                aria-label="列表构成统计"
              >
                {ipSummary.total === 0 ? (
                  <span className={summaryBadgeClass}>0 条</span>
                ) : (
                  <>
                    <span className={summaryBadgeClass}>{ipSummary.total} 条</span>
                    {ipSummary.ips > 0 && (
                      <span className={summaryBadgeClass}>{ipSummary.ips} IP</span>
                    )}
                    {ipSummary.cidrs > 0 && (
                      <span className={summaryBadgeClass}>{ipSummary.cidrs} 网段</span>
                    )}
                    {ipSummary.subscriptions > 0 && (
                      <span className={summaryBadgeClass}>{ipSummary.subscriptions} 订阅</span>
                    )}
                  </>
                )}
              </div>

              <div className="cfst-editor-actions flex shrink-0 items-center gap-1">
                <Popover open={libraryPopoverOpen} onOpenChange={setLibraryPopoverOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        className="cfst-library-popover-trigger"
                        disabled={ipStorage.blocked || importPending}
                      />
                    }
                  >
                    <Download data-icon="inline-start" aria-hidden="true" />
                    <span>{importPending ? '导入中…' : '导入 IP 库'}</span>
                    <ChevronDown data-icon="inline-end" aria-hidden="true" />
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    className="cfst-library-popover flex w-56 flex-col gap-1 p-1.5"
                  >
                    {libraryGroups.map((group, index) => (
                      <div
                        key={group.label}
                        className={`cfst-library-group flex flex-col gap-0.5 ${
                          index > 0 ? 'border-t border-border pt-1' : ''
                        }`}
                      >
                        <div className="cfst-library-group-label px-2 py-1 text-[0.6875rem] font-semibold text-muted-foreground">
                          {group.label}
                        </div>
                        {group.items.map((library) => (
                          <button
                            key={library.name}
                            type="button"
                            disabled={isLibraryImportDisabled(library, desktop)}
                            className="cfst-library-item flex w-full items-center rounded-sm px-2 py-1.5 text-left text-xs transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-45"
                            onClick={() => void handleImportLibrary(library)}
                          >
                            <span className="truncate">{library.name}</span>
                          </button>
                        ))}
                      </div>
                    ))}
                  </PopoverContent>
                </Popover>

                <span className="h-3.5 w-px bg-border" aria-hidden="true" />

                <Button
                  type="button"
                  variant="destructive-ghost"
                  size="xs"
                  aria-label="清空 IP 列表"
                  className="cfst-clear-list-btn"
                  disabled={ipStorage.blocked || importPending || !ipStorage.value}
                  onClick={handleClearIpList}
                >
                  清空
                </Button>
              </div>
            </div>

            <Textarea
              id="ip-list"
              ref={textareaRef}
              aria-label="IP 列表"
              className="cfst-ip-textarea field-sizing-fixed min-h-0 flex-1 overflow-auto rounded-none border-0 bg-transparent px-3 py-2 font-mono text-xs/5 shadow-none focus-visible:ring-0 md:text-xs/5 dark:bg-transparent"
              wrap="off"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              placeholder={'203.0.113.10\n203.0.113.20:443\n198.51.100.0/24\nhttps://…'}
              value={ipStorage.value}
              disabled={ipStorage.blocked}
              onChange={(event) => {
                setImportStatus(null)
                ipStorage.edit(event.currentTarget.value)
              }}
              onBlur={ipStorage.commit}
            />

            <div className="cfst-editor-footer flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border bg-sidebar px-2.5 text-[0.6875rem]">
              <output
                className={`cfst-editor-status min-w-0 truncate ${footerFeedback.className}`}
                title={footerFeedback.message || undefined}
              >
                {footerFeedback.message}
              </output>
              {storageError ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="cfst-editor-retry shrink-0"
                  onClick={ipStorage.retry}
                >
                  {ipStorage.status.state === 'load-error' ? '重新读取' : '重试保存'}
                </Button>
              ) : (
                <span className="cfst-editor-comment-hint shrink-0 font-mono text-[0.6875rem] text-muted-foreground">
                  #备注
                </span>
              )}
            </div>
          </div>

          {preview && <CfstCandidateReport result={preview} onSelectLine={selectSourceLine} />}
          {currentCheck?.error && (
            <Alert
              variant="destructive"
              className="cfst-candidate-check-error max-h-24 shrink-0 overflow-y-auto"
            >
              <AlertDescription className="cfst-candidate-check-message wrap-anywhere">
                {currentCheck.error}
              </AlertDescription>
            </Alert>
          )}

          {/* Collapsible Sampling & Port Section */}
          <Collapsible
            className="cfst-advanced-settings shrink-0 overflow-hidden rounded-lg border border-border bg-sidebar"
            open={advancedOpen}
            onOpenChange={onAdvancedOpenChange}
          >
            <CollapsibleTrigger
              className="cfst-advanced-trigger group flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/30"
              type="button"
            >
              <span className="cfst-advanced-heading flex items-center gap-1.5">
                <span className="cfst-advanced-label text-xs font-semibold">抽样与端口</span>
                {hasAdvancedError && <span className={errorBadgeClass}>参数无效</span>}
              </span>
              <span className="cfst-advanced-summary flex min-w-0 items-center gap-1.5">
                <span className={candidateLimitInvalid ? errorBadgeClass : summaryBadgeClass}>
                  {limitSummaryText}
                </span>
                <span className={fallbackPortInvalid ? errorBadgeClass : summaryBadgeClass}>
                  {portSummaryText}
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[panel-open]:rotate-180"
                />
              </span>
            </CollapsibleTrigger>

            <CollapsibleContent
              keepMounted
              className="cfst-advanced-panel flex flex-col gap-3 border-t border-border bg-background p-3"
            >
              <settingsForm.Field name="candidateLimit">
                {(field) => {
                  const invalid =
                    !field.state.meta.isValid &&
                    (field.state.meta.isBlurred || submissionAttempts > 0)
                  const id = 'cfst-candidateLimit'
                  const errorId = `${id}-error`
                  return (
                    <Field className="cfst-candidate-limit gap-1.5" data-invalid={invalid}>
                      <div className="flex items-center justify-between gap-2">
                        <FieldLabel htmlFor={id}>每轮候选 IP 上限</FieldLabel>
                        <span className="font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                          {candidateLimitBounds.min}–{candidateLimitBounds.max}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="w-28 shrink-0">
                          <InputNumber
                            id={id}
                            {...candidateLimitBounds}
                            disabled={settingsBlocked}
                            value={Number.isNaN(field.state.value) ? null : field.state.value}
                            onBlur={field.handleBlur}
                            onValueChange={field.handleChange}
                            inputProps={{
                              'aria-invalid': invalid,
                              'aria-describedby': invalid ? errorId : undefined,
                            }}
                          />
                        </div>
                        <div className="cfst-limit-presets flex flex-wrap gap-1">
                          {limitPresets.map((preset) => {
                            const active = field.state.value === preset
                            return (
                              <button
                                key={preset}
                                type="button"
                                disabled={settingsBlocked}
                                className={`${presetChipBaseClass} ${
                                  active
                                    ? 'border-primary bg-primary text-primary-foreground'
                                    : 'border-border bg-muted text-text-normal hover:bg-accent hover:text-foreground'
                                }`}
                                onClick={() => field.handleChange(preset)}
                              >
                                {preset}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                      {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
                    </Field>
                  )
                }}
              </settingsForm.Field>

              <fieldset className="cfst-port-strategy flex flex-col gap-2 border-t border-border pt-2.5">
                <legend className="mb-2 text-xs font-medium text-foreground">缺省端口策略</legend>

                <div className="cfst-port-mode-track grid grid-cols-3 gap-0.5 rounded-md border border-border bg-muted p-0.5">
                  {portModeOptions.map((option) => {
                    const checked = portStrategy === option.value
                    return (
                      <label
                        key={option.value}
                        className={`cfst-port-mode-option inline-flex h-6 cursor-pointer items-center justify-center rounded-sm text-xs font-medium transition-colors select-none has-focus-visible:ring-2 has-focus-visible:ring-ring/30 has-disabled:pointer-events-none has-disabled:opacity-50 ${
                          checked
                            ? 'bg-background text-foreground shadow-2xs'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <input
                          type="radio"
                          name="cfst-port-strategy"
                          value={option.value}
                          checked={checked}
                          disabled={settingsBlocked}
                          className="sr-only"
                          onChange={() => handlePortStrategyChange(option.value)}
                        />
                        <span>{option.label}</span>
                      </label>
                    )
                  })}
                </div>

                {portStrategy === 'fixed' ? (
                  <settingsForm.Field name="fallbackPort">
                    {(field) => {
                      const invalid =
                        !field.state.meta.isValid &&
                        (field.state.meta.isBlurred || submissionAttempts > 0)
                      const id = 'cfst-fallbackPort'
                      const errorId = `${id}-error`
                      return (
                        <Field className="cfst-fallback-port gap-1.5" data-invalid={invalid}>
                          <FieldLabel htmlFor={id} className="sr-only">
                            固定端口
                          </FieldLabel>
                          <div className="flex items-center gap-2">
                            <div className="w-28 shrink-0">
                              <InputNumber
                                id={id}
                                {...fallbackPortBounds}
                                disabled={settingsBlocked}
                                value={formatFixedPortValue(field.state.value)}
                                onBlur={field.handleBlur}
                                onValueChange={(value) => {
                                  field.handleChange(value === null ? Number.NaN : value)
                                }}
                                inputProps={{
                                  placeholder: `${fallbackPortBounds.min}–${fallbackPortBounds.max}`,
                                  'aria-invalid': invalid,
                                  'aria-describedby': invalid ? errorId : undefined,
                                }}
                              />
                            </div>
                            <div className="cfst-port-presets flex flex-wrap gap-1">
                              {fixedPortPresets.map((port) => {
                                const active = field.state.value === port
                                return (
                                  <button
                                    key={port}
                                    type="button"
                                    disabled={settingsBlocked}
                                    className={`${presetChipBaseClass} ${
                                      active
                                        ? 'border-primary bg-primary text-primary-foreground'
                                        : 'border-border bg-muted text-text-normal hover:bg-accent hover:text-foreground'
                                    }`}
                                    onClick={() => field.handleChange(port)}
                                  >
                                    {port}
                                  </button>
                                )
                              })}
                            </div>
                          </div>
                          {invalid && <FieldError id={errorId} errors={field.state.meta.errors} />}
                        </Field>
                      )
                    }}
                  </settingsForm.Field>
                ) : (
                  <div
                    className="cfst-port-pool-strip flex flex-wrap items-center gap-1 rounded-md border border-border bg-sidebar px-2.5 py-1.5"
                    aria-label="随机端口池"
                  >
                    <span className="mr-1 text-[0.6875rem] text-muted-foreground">端口池</span>
                    {cloudflarePortPools[portStrategy].map((port) => (
                      <span
                        key={port}
                        className="rounded-[4px] border border-border bg-background px-1.5 py-0.5 font-mono text-[0.6875rem] text-text-normal tabular-nums"
                      >
                        {port}
                      </span>
                    ))}
                  </div>
                )}
              </fieldset>
            </CollapsibleContent>
          </Collapsible>
        </div>

        <SheetFooter className="cfst-sources-footer">
          <Button
            type="button"
            variant="outline"
            className="cfst-check-candidates"
            disabled={checkBlocked}
            onClick={() => void checkCandidates()}
          >
            {checking ? '正在检查…' : '检查候选'}
          </Button>
          <Button
            type="button"
            className="cfst-start-from-sources"
            disabled={
              cannotStart ||
              checking ||
              importPending ||
              (preview !== undefined && preview.total === null)
            }
            onClick={() => {
              onStartProbe(
                currentCheck && preview?.previewId
                  ? {
                      input: currentCheck.input,
                      id: preview.previewId,
                      consume: () => setCandidateCheck(null),
                    }
                  : undefined,
              )
            }}
          >
            <Play data-icon="inline-start" aria-hidden="true" />
            {startLabel}
          </Button>
        </SheetFooter>

        {open && !networkPromptOpen && <ToastViewport className="absolute right-3 bottom-14" />}
      </SheetContent>
    </Sheet>
  )
}
