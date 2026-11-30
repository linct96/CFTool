import { ArrowRight, Check, Copy, Download, Play } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ProbeStatusBar } from '@/ProbeStatusBar'
import type { ProbeStatusBarConfig, ProbeStatusMetric } from '@/ProbeStatusBar'
import {
  cfstRowKey,
  collectSelectedCfstRows,
  filterCfstResults,
  formatCfstCsv,
  projectCfstResults,
} from '@/result-model'
import type { CfstSortKey, LiveProbeState, ProbeGroup, SortDir } from '@/result-model'
import {
  BulkActionBar,
  ProbeOutcome,
  RowFeedbackPopover,
  SortHeaderButton,
  actionsCell,
  endpointCell,
  formatLatency,
  metricCell,
  useCopyFeedback,
} from '@/results-shared'
import type { RowFeedbackItem } from '@/results-shared'
import { formatCfstHandoffEntry } from '@/xray-targets'

const retestActions = [
  { label: '重测延迟', download: false },
  { label: '重测下载', download: true },
]

export function CfstResults({
  visible,
  groups: savedGroups,
  live: preview,
  showDownload: initialDownload,
  retest,
  selection,
  statusBar,
  emptyState,
  emptyTitle = '没有符合条件的结果',
}: {
  visible: boolean
  groups?: ProbeGroup[]
  live?: LiveProbeState
  showDownload: boolean
  retest?: {
    disabled: boolean
    run: (endpoint: string, download: boolean) => void
    active?: {
      endpoint: string
      download: boolean
      cancelling: boolean
      confirming: boolean
      warning: boolean
      stop: () => void
    }
    feedback?: RowFeedbackItem
  }
  selection?: {
    rowKeys: ReadonlySet<string>
    disabled: boolean
    handoffDisabled: boolean
    onSendToXray: (entries: string[], autoStart: boolean) => void
    change: (rowKey: string, checked: boolean) => void
    replace: (rowKeys: string[]) => void
  }
  statusBar?: ProbeStatusBarConfig
  emptyState?: ReactNode
  emptyTitle?: string
}) {
  const groups = visible ? savedGroups : undefined
  const live = visible ? preview : undefined
  const { copiedKey, copyValue } = useCopyFeedback()
  const [search, setSearch] = useState('')
  const [coloFilter, setColoFilter] = useState<string | null>(null)
  const [zeroLossOnly, setZeroLossOnly] = useState(false)
  const [topCountInput, setTopCountInput] = useState('10')
  const [sort, setSort] = useState<{ key: CfstSortKey; dir: SortDir }>({
    key: 'default',
    dir: 'asc',
  })

  const model = useMemo(() => projectCfstResults(groups, live), [groups, live])
  const { isLive, rows, hasSourceRows, coloCounts, bestKey, bestLatency, bestColo, zeroLossCount } =
    model
  const cfstCount = rows.length
  const showDownload =
    initialDownload || retest?.active?.download || rows.some((row) => row.speed != null)
  const { sortedRows, effectiveColoFilter, effectiveSortKey, hasActiveFilter, visibleSelectable } =
    useMemo(
      () => filterCfstResults(model, search, coloFilter, zeroLossOnly, showDownload, sort),
      [model, search, coloFilter, zeroLossOnly, showDownload, sort],
    )

  if (!visible) return null

  const hasTableRows = sortedRows.length > 0
  const topCount = Number(topCountInput)
  const canSelectTop = Number.isSafeInteger(topCount) && topCount > 0
  const selectedVisibleCount = selection
    ? visibleSelectable.filter((key) => selection.rowKeys.has(key)).length
    : 0
  const selectedRows =
    selection && !selection.disabled
      ? collectSelectedCfstRows(selection.rowKeys, sortedRows, rows)
      : []
  const showBulkBar = selectedRows.length > 0

  function selectTop() {
    if (!selection || selection.disabled || !canSelectTop) return
    selection.replace(visibleSelectable.slice(0, topCount))
  }

  function exportSelectedCsv() {
    const csv = new Blob(['\uFEFF', formatCfstCsv(selectedRows)], {
      type: 'text/csv;charset=utf-8',
    })
    const url = URL.createObjectURL(csv)
    const link = document.createElement('a')
    link.className = 'cfst-csv-download-link'
    link.href = url
    link.download = 'cfst-selected.csv'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function toggleSort(key: Exclude<CfstSortKey, 'default'>) {
    setSort((current) => {
      if (current.key === key) {
        if (
          (key === 'speed' && current.dir === 'desc') ||
          (key !== 'speed' && current.dir === 'asc')
        ) {
          return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        }
        return { key: 'default', dir: 'asc' }
      }
      return { key, dir: key === 'speed' ? 'desc' : 'asc' }
    })
  }

  function clearFilters() {
    setSearch('')
    setColoFilter(null)
    setZeroLossOnly(false)
  }

  const coloEntries = [...coloCounts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )

  const footerMetrics: ProbeStatusMetric[] | undefined = hasSourceRows
    ? [
        ...(Number.isFinite(bestLatency)
          ? [
              {
                id: 'best',
                label: '最快 CFST',
                value: `${bestColo ? `${bestColo} ` : ''}${bestLatency.toFixed(1)} ms`,
                pill: true,
                flashKey: isLive ? `${bestColo ?? ''}:${bestLatency.toFixed(1)}` : 'static',
              },
            ]
          : []),
        ...(cfstCount > 0
          ? [
              {
                id: 'zeroloss',
                label: '零丢包',
                value: `${zeroLossCount} / ${cfstCount}`,
                ratioPct: Math.round((zeroLossCount / cfstCount) * 100),
              },
            ]
          : []),
      ]
    : undefined

  const footerCountText = hasSourceRows
    ? hasActiveFilter
      ? `匹配 ${sortedRows.length} / 共 ${rows.length} 条`
      : `共 ${sortedRows.length} 条`
    : undefined

  return (
    <div className="cfst-results-view flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="cfst-results-body relative flex min-h-0 min-w-0 flex-1 flex-col">
        {hasSourceRows && (
          <div className="cfst-filter-strip flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-1.5">
            <div className="cfst-filter-controls flex min-w-0 flex-wrap items-center gap-1.5">
              <Input
                type="search"
                aria-label="筛选 IP、机房或备注"
                placeholder="搜索 IP / 机房 / 备注…"
                className="cfst-filter-search h-6 w-40 text-xs"
                value={search}
                onChange={(event) => setSearch(event.currentTarget.value)}
              />
              {coloEntries.length > 0 && (
                <fieldset
                  className="cfst-colo-filters m-0 flex flex-wrap items-center gap-1 border-0 p-0"
                  aria-label="按机房筛选"
                >
                  <button
                    type="button"
                    aria-pressed={effectiveColoFilter === null}
                    className={`cfst-colo-chip inline-flex h-6 items-center rounded-full border px-2 font-mono text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 ${
                      effectiveColoFilter === null
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                    }`}
                    onClick={() => setColoFilter(null)}
                  >
                    全部
                  </button>
                  {coloEntries.map(([colo, count]) => (
                    <button
                      key={colo}
                      type="button"
                      aria-pressed={effectiveColoFilter === colo}
                      className={`cfst-colo-chip inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-[0.6875rem] tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 ${
                        effectiveColoFilter === colo
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                      }`}
                      onClick={() => setColoFilter((current) => (current === colo ? null : colo))}
                    >
                      <span>{colo}</span>
                      <span className="opacity-75">{count}</span>
                    </button>
                  ))}
                </fieldset>
              )}
              <button
                type="button"
                aria-pressed={zeroLossOnly}
                className={`cfst-zeroloss-chip inline-flex h-6 items-center rounded-full border px-2 text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 ${
                  zeroLossOnly
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                }`}
                onClick={() => setZeroLossOnly((current) => !current)}
              >
                仅零丢包
              </button>
            </div>
            {selection && !selection.disabled && visibleSelectable.length > 0 && (
              <div className="cfst-quick-select flex shrink-0 items-center gap-1">
                <Input
                  type="number"
                  min={1}
                  step={1}
                  aria-label="前 N 条的数量"
                  className="cfst-select-top-count h-6 w-16 tabular-nums"
                  value={topCountInput}
                  onChange={(event) => setTopCountInput(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') selectTop()
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="cfst-select-top-button"
                  disabled={!canSelectTop}
                  onClick={selectTop}
                >
                  选取前 {canSelectTop ? topCount : 'N'} 条
                </Button>
              </div>
            )}
          </div>
        )}

        <Table
          className="cfst-results-table table-fixed border-separate border-spacing-0 tabular-nums"
          containerProps={{
            className: `cfst-results-scroll min-h-0 min-w-0 overflow-auto [scrollbar-gutter:stable] ${
              hasTableRows ? 'flex-1' : 'hidden'
            } ${showBulkBar ? 'pb-20' : ''}`,
            tabIndex: 0,
            role: 'region',
            'aria-label': 'CFST 初筛结果表格',
          }}
        >
          <TableCaption className="cfst-results-caption sr-only">CFST 初筛结果</TableCaption>
          <TableHeader className="cfst-results-header sticky top-0 z-20 bg-sidebar [&_tr]:border-b-0">
            <TableRow className="cfst-results-columns hover:bg-transparent">
              <TableHead
                scope="col"
                className={`${endpointCell} cfst-endpoint-column h-8 w-64 bg-sidebar pl-3 text-muted-foreground`}
              >
                <div className="cfst-endpoint-head flex items-center gap-2">
                  <div className="cfst-select-all-slot flex w-4 shrink-0 items-center justify-center">
                    {selection && !selection.disabled && visibleSelectable.length > 0 && (
                      <Checkbox
                        className="cfst-select-all-checkbox after:-inset-x-1"
                        aria-label="全选当前列表 IP"
                        checked={selectedVisibleCount === visibleSelectable.length}
                        indeterminate={
                          selectedVisibleCount > 0 &&
                          selectedVisibleCount < visibleSelectable.length
                        }
                        onCheckedChange={(checked) => {
                          const visibleSet = new Set(visibleSelectable)
                          if (checked) {
                            selection.replace([
                              ...new Set([...selection.rowKeys, ...visibleSelectable]),
                            ])
                          } else {
                            selection.replace(
                              [...selection.rowKeys].filter((key) => !visibleSet.has(key)),
                            )
                          }
                        }}
                      />
                    )}
                  </div>
                  <span>IP / 端口</span>
                </div>
              </TableHead>
              <TableHead
                scope="col"
                className={`${metricCell} cfst-colo-column h-8 w-20 text-muted-foreground`}
              >
                机房
              </TableHead>
              <TableHead
                scope="col"
                aria-sort={
                  effectiveSortKey === 'latency'
                    ? sort.dir === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : undefined
                }
                className={`${metricCell} cfst-latency-column h-8 w-28 text-muted-foreground`}
              >
                <SortHeaderButton
                  label="CFST 延迟"
                  active={effectiveSortKey === 'latency'}
                  dir={sort.dir}
                  onClick={() => toggleSort('latency')}
                />
              </TableHead>
              <TableHead
                scope="col"
                title="成功次数/总次数"
                className={`${metricCell} cfst-outcome-column h-8 w-24 text-muted-foreground`}
              >
                CFST 探测
              </TableHead>
              {showDownload && (
                <TableHead
                  scope="col"
                  aria-sort={
                    effectiveSortKey === 'speed'
                      ? sort.dir === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                  className={`${metricCell} cfst-speed-column h-8 w-28 text-muted-foreground`}
                >
                  <SortHeaderButton
                    label="下载速度"
                    active={effectiveSortKey === 'speed'}
                    dir={sort.dir}
                    onClick={() => toggleSort('speed')}
                  />
                </TableHead>
              )}
              {retest && (
                <TableHead
                  scope="col"
                  className={`${actionsCell} cfst-actions-column h-8 w-44 bg-sidebar text-muted-foreground`}
                >
                  操作
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody className="cfst-results-rows">
            {sortedRows.map((scan) => {
              const { endpoint, notes, archive_port } = scan
              const key = cfstRowKey(scan)
              const isBest = key === bestKey
              const copied = copiedKey === key
              const selected = selection?.rowKeys.has(key) ?? false
              const noteText = (
                archive_port === undefined ? notes : [...notes, `原分组端口 ${archive_port}`]
              ).join(' · ')
              const activeRetest = retest?.active?.endpoint === endpoint ? retest.active : undefined
              const feedback = retest?.feedback?.key === endpoint ? retest.feedback : undefined
              return (
                <TableRow
                  key={key}
                  data-state={selected ? 'selected' : undefined}
                  className="cfst-result-row bg-background hover:bg-muted"
                >
                  <TableHead
                    scope="row"
                    className={`${endpointCell} cfst-endpoint-cell bg-inherit pr-0 pl-3 font-mono font-normal`}
                  >
                    <div className="cfst-endpoint-layout grid grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 pr-2">
                      <div className="cfst-selection-slot">
                        {selection && !selection.disabled && (
                          <Checkbox
                            className="cfst-endpoint-checkbox after:-inset-x-1"
                            aria-label={`选择 ${endpoint}${archive_port === undefined ? '' : `，原分组端口 ${archive_port}`}`}
                            checked={selected}
                            onCheckedChange={(checked) => selection.change(key, checked)}
                          />
                        )}
                      </div>
                      <div
                        className={`cfst-endpoint-content flex min-w-0 ${
                          noteText ? 'flex-col items-start' : 'items-center gap-1.5'
                        }`}
                      >
                        <button
                          type="button"
                          className="cfst-copy-endpoint group/copy -mx-1 inline-flex min-w-0 items-center gap-1 rounded-sm px-1 py-0.5 text-left font-medium text-foreground transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/30"
                          title={`复制 ${endpoint}`}
                          aria-label={`复制 ${endpoint}`}
                          onClick={() => copyValue(key, endpoint)}
                        >
                          <span className="cfst-endpoint-label truncate">{endpoint}</span>
                          {copied ? (
                            <Check className="size-3 shrink-0 text-status-ok" aria-hidden="true" />
                          ) : (
                            <Copy
                              className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/copy:opacity-100 group-focus-visible/copy:opacity-100"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                        {noteText && (
                          <span
                            className="cfst-endpoint-note max-w-full truncate font-sans text-xs text-muted-foreground"
                            title={noteText}
                          >
                            {noteText}
                          </span>
                        )}
                      </div>
                    </div>
                  </TableHead>
                  <TableCell className={`${metricCell} cfst-colo-cell font-mono`}>
                    {scan.colo || '—'}
                  </TableCell>
                  <TableCell
                    className={`${metricCell} font-mono ${isBest ? 'font-semibold text-status-ok' : ''}`}
                  >
                    {formatLatency(scan.latency)}
                  </TableCell>
                  <TableCell
                    className={`${metricCell} cfst-outcome-cell font-mono text-muted-foreground`}
                  >
                    <ProbeOutcome row={scan} />
                  </TableCell>
                  {showDownload && (
                    <TableCell className={`${metricCell} cfst-speed-cell font-mono`}>
                      {activeRetest?.download ? (
                        <output className="cfst-speed-retest-badge inline-flex items-center rounded-sm bg-status-temp-surface px-1.5 py-0.5 font-sans text-xs font-medium text-status-temp">
                          {activeRetest.warning ? '待确认' : '测速中'}
                        </output>
                      ) : scan.speed == null ? (
                        '-'
                      ) : (
                        `${scan.speed.toFixed(2)} MB/s`
                      )}
                    </TableCell>
                  )}
                  {retest && (
                    <TableCell className={`${actionsCell} cfst-actions-cell bg-inherit`}>
                      {activeRetest ? (
                        <div className="cfst-row-retest-controls flex items-center justify-end gap-1">
                          {!activeRetest.download && (
                            <output className="cfst-row-retest-status text-xs text-muted-foreground">
                              {activeRetest.warning ? '待确认' : '测速中'}
                            </output>
                          )}
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="cfst-row-retest-stop shrink-0"
                            aria-label={`取消 ${endpoint} 的 CFST 重测`}
                            disabled={activeRetest.cancelling || activeRetest.confirming}
                            onClick={activeRetest.stop}
                          >
                            {activeRetest.cancelling ? '取消中…' : '取消'}
                          </Button>
                        </div>
                      ) : (
                        <div className="cfst-row-actions flex items-center justify-end gap-1">
                          {feedback && (
                            <RowFeedbackPopover endpoint={endpoint} items={[feedback]} />
                          )}
                          {retestActions.map(({ label, download }) => (
                            <Button
                              key={label}
                              type="button"
                              size="xs"
                              variant="ghost"
                              className={`cfst-row-retest ${download ? 'cfst-retest-download' : 'cfst-retest-latency'} shrink-0 text-muted-foreground`}
                              aria-label={`${label}：${endpoint}`}
                              disabled={retest.disabled}
                              onClick={() => retest.run(endpoint, download)}
                            >
                              {label}
                            </Button>
                          ))}
                        </div>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              )
            })}
          </TableBody>
        </Table>

        {showBulkBar && selection && (
          <BulkActionBar
            count={selectedRows.length}
            className="cfst-bulk-bar"
            countClassName="cfst-bulk-count"
            statusMessage={copiedKey === 'bulk-cfst-ips' ? '已复制所选 IP' : ''}
          >
            <Button
              type="button"
              className="cfst-bulk-send-start gap-1.5 px-3"
              disabled={selection.handoffDisabled}
              focusableWhenDisabled
              onClick={() => selection.onSendToXray(selectedRows.map(formatCfstHandoffEntry), true)}
            >
              <Play data-icon="inline-start" aria-hidden="true" />
              送入并立即测速
            </Button>
            <Button
              type="button"
              variant="outline"
              className="cfst-bulk-send-append gap-1.5 px-2.5"
              disabled={selection.handoffDisabled}
              focusableWhenDisabled
              onClick={() =>
                selection.onSendToXray(selectedRows.map(formatCfstHandoffEntry), false)
              }
            >
              <ArrowRight data-icon="inline-start" aria-hidden="true" />
              加入 Xray 列表
            </Button>
            <Button
              type="button"
              variant="outline"
              className="cfst-bulk-copy gap-1.5 px-2.5"
              onClick={() =>
                copyValue('bulk-cfst-ips', selectedRows.map((row) => row.endpoint).join('\n'))
              }
            >
              {copiedKey === 'bulk-cfst-ips' ? (
                <Check data-icon="inline-start" className="text-status-ok" aria-hidden="true" />
              ) : (
                <Copy data-icon="inline-start" aria-hidden="true" />
              )}
              {copiedKey === 'bulk-cfst-ips' ? '已复制' : '复制 IP'}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="cfst-bulk-export gap-1.5 px-2.5"
              onClick={exportSelectedCsv}
            >
              <Download data-icon="inline-start" aria-hidden="true" />
              导出所选 CSV
            </Button>
          </BulkActionBar>
        )}

        {!hasSourceRows &&
          (emptyState ?? (
            <Empty className="cfst-results-empty min-h-0">
              <EmptyHeader>
                <EmptyTitle>{isLive ? '等待批次返回成绩' : emptyTitle}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ))}

        {hasSourceRows && !hasTableRows && (
          <Empty className="cfst-filtered-empty min-h-0">
            <EmptyHeader>
              <EmptyTitle>没有匹配筛选条件的结果</EmptyTitle>
            </EmptyHeader>
            {hasActiveFilter && (
              <Button type="button" size="sm" variant="outline" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
          </Empty>
        )}
      </div>

      {statusBar && (
        <ProbeStatusBar {...statusBar} metrics={footerMetrics} countText={footerCountText} />
      )}
    </div>
  )
}
