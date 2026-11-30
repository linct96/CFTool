import { Check, Copy, Play, Star, Trash2 } from 'lucide-react'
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
import type { ProbeRow } from '@/desktop/contract'
import { filterXrayResults, projectXrayResults, rowProbeKey } from '@/result-model'
import type {
  AvailabilityFilter,
  FavoriteRowSnapshot,
  LiveProbeState,
  ProbeGroup,
  RowProbe,
  RowProbeUpdates,
  SortDir,
  TargetTypeFilter,
  XraySortKey,
} from '@/result-model'
import {
  BulkActionBar,
  ProbeOutcome,
  RowFeedbackPopover,
  SortHeaderButton,
  actionsCell,
  endpointCell,
  metricCell,
  useCopyFeedback,
} from '@/results-shared'

export type RowProbeControls = {
  message: string
  awaitingConfirm: boolean
  stop: () => void
  stopLabel: string
  stopDisabled: boolean
}

function XrayWhisker({
  row,
  minBound,
  maxBound,
}: {
  row: ProbeRow
  minBound: number
  maxBound: number
}) {
  if (row.latency == null) return <span className="text-muted-foreground">—</span>
  const hasRange = row.latency_min != null && row.latency_max != null
  const rangeSpan = Math.max(1, maxBound - minBound)
  const low = row.latency_min ?? row.latency
  const high = row.latency_max ?? row.latency
  const leftPct = Math.min(88, Math.max(2, ((low - minBound) / rangeSpan) * 100))
  const rightPct = Math.min(98, Math.max(leftPct + 6, ((high - minBound) / rangeSpan) * 100))
  const medPct = Math.min(
    rightPct - 1,
    Math.max(leftPct + 1, ((row.latency - minBound) / rangeSpan) * 100),
  )

  return (
    <div className="xray-whisker flex max-w-full items-center justify-center gap-1.5 font-mono">
      {hasRange && (
        <div
          className="xray-whisker-track relative h-1.5 w-12 min-w-4 rounded-full border border-border bg-muted"
          aria-hidden="true"
        >
          <div
            className="xray-whisker-span absolute inset-y-0 rounded-full bg-foreground/30"
            style={{ left: `${leftPct}%`, width: `${rightPct - leftPct}%` }}
          />
          <div
            className="xray-whisker-median absolute -inset-y-0.5 w-0.5 rounded-full bg-foreground"
            style={{ left: `${medPct}%` }}
          />
        </div>
      )}
      <span className="xray-median font-medium text-foreground">{row.latency.toFixed(1)} ms</span>
      {hasRange && (
        <span className="xray-range text-[0.6875rem] text-muted-foreground">
          {Math.round(low)}–{Math.round(high)}
        </span>
      )}
    </div>
  )
}

export function XrayResults({
  visible,
  groups: savedGroups,
  live: preview,
  actions,
  removeRow,
  rowControls,
  rowUpdates,
  onDismissFeedback,
  selection,
  favorites,
  statusBar,
  emptyState,
  emptyTitle = '没有符合条件的结果',
}: {
  visible: boolean
  groups?: ProbeGroup[]
  live?: LiveProbeState
  actions?: { disabled: boolean; run: (target: RowProbe) => void }
  removeRow?: { disabled: boolean; run: (target: RowProbe, nodeName: string) => void }
  rowControls?: Readonly<Record<string, RowProbeControls>>
  rowUpdates?: RowProbeUpdates
  onDismissFeedback?: (keys: string[]) => void
  selection?: {
    endpoints: ReadonlySet<string>
    disabled: boolean
    retestDisabled?: boolean
    retestBatch?: () => void
    change: (endpoint: string, checked: boolean) => void
    replace: (endpoints: string[]) => void
  }
  favorites?: {
    mode: 'toggle' | 'remove'
    endpoints: ReadonlySet<string>
    disabled?: boolean
    onToggle?: (snapshot: FavoriteRowSnapshot) => void
    onBatchAdd?: (snapshots: FavoriteRowSnapshot[]) => void
    onBatchRemove?: (endpoints: string[]) => void
  }
  statusBar?: ProbeStatusBarConfig
  emptyState?: ReactNode
  emptyTitle?: string
}) {
  const groups = visible ? savedGroups : undefined
  const live = visible ? preview : undefined
  const { copiedKey, copyValue } = useCopyFeedback()
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState<TargetTypeFilter>('all')
  const [nodeFilter, setNodeFilter] = useState<number | null>(null)
  const [availabilityFilter, setAvailabilityFilter] = useState<AvailabilityFilter>('all')
  const [sort, setSort] = useState<{ key: XraySortKey; dir: SortDir }>({
    key: 'default',
    dir: 'asc',
  })

  const model = useMemo(() => projectXrayResults(groups, live), [groups, live])
  const {
    isLive,
    rows,
    hasSourceRows,
    checkedCount,
    reachableCount,
    fullPassCount,
    bestLatency,
    minBound,
    maxBound,
    nodeEntries,
    hasIp,
    hasDomain,
    buildFavoriteSnapshot,
  } = model

  const {
    tableRows,
    effectiveTypeFilter,
    effectiveNodeFilter,
    hasActiveFilter,
    visibleSelectable,
  } = useMemo(
    () =>
      filterXrayResults(model, {
        search,
        typeFilter,
        nodeFilter,
        availabilityFilter,
        sort,
      }),
    [model, search, typeFilter, nodeFilter, availabilityFilter, sort],
  )

  if (!visible) return null

  const hasTableRows = tableRows.length > 0
  const showActionsColumn = Boolean(actions || removeRow || rowControls || favorites)
  const selectedVisibleCount = selection
    ? visibleSelectable.filter((endpoint) => selection.endpoints.has(endpoint)).length
    : 0
  const showBulkBar = Boolean(selection && !selection.disabled && selection.endpoints.size > 0)

  function toggleSort() {
    setSort((current) => {
      if (current.key === 'xray') {
        if (current.dir === 'asc') return { key: 'xray', dir: 'desc' }
        return { key: 'default', dir: 'asc' }
      }
      return { key: 'xray', dir: 'asc' }
    })
  }

  function clearFilters() {
    setSearch('')
    setTypeFilter('all')
    setNodeFilter(null)
    setAvailabilityFilter('all')
  }

  const footerMetrics: ProbeStatusMetric[] | undefined = hasSourceRows
    ? [
        ...(Number.isFinite(bestLatency)
          ? [
              {
                id: 'best',
                label: '最快延迟',
                value: `${bestLatency.toFixed(1)} ms`,
                pill: true,
                flashKey: isLive ? bestLatency.toFixed(1) : 'static',
              },
            ]
          : []),
        {
          id: 'reachable',
          label: '可用',
          value: `${reachableCount} / ${rows.length}`,
          ratioPct: Math.round((reachableCount / rows.length) * 100),
        },
        {
          id: 'fullpass',
          label: '全通',
          value: `${fullPassCount} / ${rows.length}`,
          hideCompact: true,
        },
      ]
    : undefined

  const footerCountText = hasSourceRows
    ? hasActiveFilter
      ? `匹配 ${tableRows.length} / 共 ${rows.length} 条`
      : `共 ${rows.length} 条`
    : undefined

  const effectiveProgress: [number, number] | null =
    statusBar?.progress ?? (isLive && rows.length > 0 ? [checkedCount, rows.length] : null)

  return (
    <div className="xray-results-view flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="xray-results-body relative flex min-h-0 min-w-0 flex-1 flex-col">
        {hasSourceRows && (
          <div className="xray-filter-strip flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-1.5">
            <div className="xray-filter-controls flex min-w-0 flex-wrap items-center gap-1.5">
              <Input
                type="search"
                aria-label="筛选目标、节点或备注"
                placeholder="搜索 IP / 域名 / 节点 / 备注…"
                className="xray-filter-search h-6 w-44 text-xs"
                value={search}
                onChange={(event) => setSearch(event.currentTarget.value)}
              />
              {hasIp && hasDomain && (
                <fieldset
                  className="xray-type-filters m-0 flex flex-wrap items-center gap-1 border-0 p-0"
                  aria-label="按目标类型筛选"
                >
                  {(
                    [
                      ['all', '全部'],
                      ['ip', 'IP'],
                      ['domain', '域名'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={effectiveTypeFilter === value}
                      className={`xray-type-chip inline-flex h-6 items-center rounded-full border px-2 text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 ${
                        effectiveTypeFilter === value
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                      }`}
                      onClick={() => setTypeFilter(value)}
                    >
                      {label}
                    </button>
                  ))}
                </fieldset>
              )}
              {nodeEntries.length > 1 && (
                <fieldset
                  className="xray-node-filters m-0 flex flex-wrap items-center gap-1 border-0 p-0"
                  aria-label="按节点筛选"
                >
                  <button
                    type="button"
                    aria-pressed={effectiveNodeFilter === null}
                    className={`xray-node-chip inline-flex h-6 items-center rounded-full border px-2 text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 ${
                      effectiveNodeFilter === null
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                    }`}
                    onClick={() => setNodeFilter(null)}
                  >
                    全部节点
                  </button>
                  {nodeEntries.map(({ node, name }) => (
                    <button
                      key={node}
                      type="button"
                      aria-pressed={effectiveNodeFilter === node}
                      className={`xray-node-chip inline-flex h-6 max-w-28 items-center truncate rounded-full border px-2 text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 ${
                        effectiveNodeFilter === node
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                      }`}
                      title={name}
                      onClick={() => setNodeFilter((current) => (current === node ? null : node))}
                    >
                      <span className="truncate">{name}</span>
                    </button>
                  ))}
                </fieldset>
              )}
              <fieldset
                className="xray-availability-filters m-0 flex flex-wrap items-center gap-1 border-0 p-0"
                aria-label="按可用性筛选"
              >
                {(
                  [
                    ['all', '全部状态'],
                    ['reachable', '仅可用'],
                    ['full', '仅全通'],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={availabilityFilter === value}
                    className={`xray-availability-chip inline-flex h-6 items-center rounded-full border px-2 text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 ${
                      availabilityFilter === value
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                    }`}
                    onClick={() => setAvailabilityFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </fieldset>
            </div>
            {selection && !selection.disabled && visibleSelectable.length >= 2 && (
              <div className="xray-quick-select flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="xray-select-top5"
                  onClick={() => selection.replace(visibleSelectable.slice(0, 5))}
                >
                  选前 5
                </Button>
                {visibleSelectable.length > 5 && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="xray-select-top10"
                    onClick={() => selection.replace(visibleSelectable.slice(0, 10))}
                  >
                    选前 10
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        <Table
          className="xray-results-table table-fixed border-separate border-spacing-0 tabular-nums"
          containerProps={{
            className: `xray-results-scroll min-h-0 min-w-0 overflow-auto [scrollbar-gutter:stable] ${
              hasTableRows ? 'flex-1' : 'hidden'
            } ${showBulkBar ? 'pb-20' : ''}`,
            tabIndex: 0,
            role: 'region',
            'aria-label': 'Xray 测速结果表格',
          }}
        >
          <TableCaption className="xray-results-caption sr-only">Xray 测速结果</TableCaption>
          <TableHeader className="xray-results-header sticky top-0 z-20 bg-sidebar [&_tr]:border-b-0">
            <TableRow className="xray-results-columns hover:bg-transparent">
              <TableHead
                scope="col"
                className={`${endpointCell} xray-endpoint-column h-8 w-58 bg-sidebar pl-3 text-muted-foreground`}
              >
                <div className="xray-endpoint-head flex items-center gap-2">
                  <div className="xray-select-all-slot flex w-4 shrink-0 items-center justify-center">
                    {selection && !selection.disabled && visibleSelectable.length > 0 && (
                      <Checkbox
                        className="xray-select-all-checkbox after:-inset-x-1"
                        aria-label="全选当前列表入口"
                        checked={selectedVisibleCount === visibleSelectable.length}
                        indeterminate={
                          selectedVisibleCount > 0 &&
                          selectedVisibleCount < visibleSelectable.length
                        }
                        onCheckedChange={(checked) => {
                          const visibleSet = new Set(visibleSelectable)
                          if (checked) {
                            selection.replace([
                              ...new Set([...selection.endpoints, ...visibleSelectable]),
                            ])
                          } else {
                            selection.replace(
                              [...selection.endpoints].filter(
                                (endpoint) => !visibleSet.has(endpoint),
                              ),
                            )
                          }
                        }}
                      />
                    )}
                  </div>
                  <span>目标 / 端口</span>
                </div>
              </TableHead>
              <TableHead
                scope="col"
                className={`${metricCell} xray-node-column h-8 w-28 text-muted-foreground`}
              >
                节点
              </TableHead>
              <TableHead
                scope="col"
                title="成功次数/总次数"
                className={`${metricCell} xray-outcome-column h-8 w-21 text-muted-foreground`}
              >
                可用性
              </TableHead>
              <TableHead
                scope="col"
                aria-sort={
                  sort.key === 'xray'
                    ? sort.dir === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : undefined
                }
                className={`${metricCell} xray-latency-column h-8 w-44 text-muted-foreground`}
              >
                <SortHeaderButton
                  label="Xray 204（低–中–高）"
                  active={sort.key === 'xray'}
                  dir={sort.dir}
                  onClick={toggleSort}
                />
              </TableHead>
              {showActionsColumn && (
                <TableHead
                  scope="col"
                  className={`${actionsCell} xray-actions-column h-8 w-36 bg-sidebar text-muted-foreground`}
                >
                  操作
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody className="xray-results-rows">
            {tableRows.map(({ item, isFirstForEndpoint }) => {
              const { key, node, nodeName, endpoint, isIp, notes, row, testing } = item
              const target: RowProbe = { kind: 'xray', endpoint, node }
              const targetKey = rowProbeKey(target)
              const task = rowControls?.[targetKey]
              const canShowDelete = Boolean(row && !isLive && removeRow)
              const feedback = rowUpdates?.[targetKey]
              const feedbackItems = feedback?.message
                ? [
                    {
                      key: targetKey,
                      message: feedback.message,
                      error: Boolean(feedback.error),
                      retry: actions
                        ? { disabled: actions.disabled, run: () => actions.run(target) }
                        : undefined,
                    },
                  ]
                : []
              const copied = copiedKey === key
              const noteText = notes.join(' · ')
              const selected = selection?.endpoints.has(endpoint) ?? false
              const favorited = favorites?.endpoints.has(endpoint) ?? false
              return (
                <TableRow
                  key={key}
                  data-state={selected ? 'selected' : undefined}
                  className={`xray-result-row group/row ${
                    task ? 'bg-muted/60 hover:bg-muted/60' : 'bg-background hover:bg-muted'
                  }`}
                >
                  <TableHead
                    scope="row"
                    className={`${endpointCell} xray-endpoint-cell bg-inherit pr-0 pl-3 font-mono font-normal`}
                  >
                    <div className="xray-endpoint-layout grid grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 pr-2">
                      <div className="xray-selection-slot">
                        {selection && !selection.disabled && isFirstForEndpoint && !task && (
                          <Checkbox
                            className="xray-endpoint-checkbox after:-inset-x-1"
                            aria-label={`选择 ${endpoint}`}
                            checked={selected}
                            onCheckedChange={(checked) => selection.change(endpoint, checked)}
                          />
                        )}
                      </div>
                      <div className="xray-endpoint-content flex min-w-0 flex-col items-start">
                        <div className="xray-endpoint-line flex max-w-full items-center gap-1.5">
                          <span className="xray-endpoint-kind shrink-0 rounded-sm border border-border bg-muted px-1 font-mono text-[0.625rem] leading-4 text-muted-foreground">
                            {isIp ? 'IP' : '域名'}
                          </span>
                          <button
                            type="button"
                            className="xray-copy-endpoint group/copy -mx-1 inline-flex min-w-0 items-center gap-1 rounded-sm px-1 py-0.5 text-left font-medium text-foreground transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/30"
                            title={`复制 ${endpoint}`}
                            aria-label={`复制 ${endpoint}`}
                            onClick={() => copyValue(key, endpoint)}
                          >
                            <span className="xray-endpoint-label truncate">{endpoint}</span>
                            {copied ? (
                              <Check
                                className="size-3 shrink-0 text-status-ok"
                                aria-hidden="true"
                              />
                            ) : (
                              <Copy
                                className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/copy:opacity-100 group-focus-visible/copy:opacity-100"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        </div>
                        {noteText && (
                          <span
                            className="xray-endpoint-note max-w-full truncate font-sans text-xs text-muted-foreground"
                            title={noteText}
                          >
                            {noteText}
                          </span>
                        )}
                      </div>
                    </div>
                  </TableHead>
                  <TableCell
                    className={`${metricCell} xray-node-cell font-mono text-muted-foreground`}
                  >
                    <div className="xray-node-name truncate" title={nodeName}>
                      {nodeName}
                    </div>
                  </TableCell>
                  <TableCell
                    className={`${metricCell} xray-outcome-cell font-mono text-muted-foreground`}
                  >
                    <ProbeOutcome row={row} testing={testing} />
                  </TableCell>
                  <TableCell className={`${metricCell} text-muted-foreground`}>
                    {row ? <XrayWhisker row={row} minBound={minBound} maxBound={maxBound} /> : '—'}
                  </TableCell>
                  {showActionsColumn && (
                    <TableCell className={`${actionsCell} xray-actions-cell bg-inherit`}>
                      {task ? (
                        <div className="xray-row-task flex flex-nowrap items-center justify-end gap-1.5">
                          <span
                            className="xray-row-task-status inline-flex min-w-0 items-center gap-1 text-[0.6875rem] text-muted-foreground"
                            title={task.message}
                          >
                            <span
                              className="xray-cell-dot size-1.5 shrink-0 animate-pulse rounded-full bg-dot-status-working"
                              aria-hidden="true"
                            />
                            <span className="truncate">
                              {task.awaitingConfirm ? '待确认' : '测速中'}
                            </span>
                          </span>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="xray-row-stop shrink-0"
                            aria-label={`${task.stopLabel}节点 ${nodeName}，${endpoint} 的重测`}
                            disabled={task.stopDisabled}
                            onClick={task.stop}
                          >
                            {task.stopLabel}
                          </Button>
                        </div>
                      ) : actions ||
                        canShowDelete ||
                        feedbackItems.length > 0 ||
                        (favorites && isFirstForEndpoint) ? (
                        <div className="xray-row-actions flex flex-nowrap items-center justify-end gap-1">
                          {feedbackItems.length > 0 && (
                            <RowFeedbackPopover
                              endpoint={endpoint}
                              items={feedbackItems}
                              onDismiss={onDismissFeedback}
                            />
                          )}
                          {!isLive && actions && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={actions.disabled}
                              aria-label={`${row ? '重测' : '测'} Xray 节点 ${nodeName}，${endpoint}`}
                              className="xray-row-retest h-6 px-1 text-[0.6875rem] text-muted-foreground group-hover/row:text-foreground hover:border-border hover:bg-background hover:text-foreground"
                              onClick={() => actions.run(target)}
                            >
                              {row ? '重测 Xray' : '测 Xray'}
                            </Button>
                          )}
                          {favorites &&
                            isFirstForEndpoint &&
                            (favorites.mode === 'toggle' ? (
                              <Button
                                type="button"
                                size="icon-sm"
                                variant="ghost"
                                disabled={favorites.disabled}
                                aria-label={favorited ? `取消收藏 ${endpoint}` : `收藏 ${endpoint}`}
                                aria-pressed={favorited}
                                title={favorited ? '取消收藏' : '收藏'}
                                className={`xray-row-favorite size-6 shrink-0 ${
                                  favorited
                                    ? 'text-status-warn hover:text-status-warn'
                                    : 'text-muted-foreground opacity-75 group-hover/row:text-foreground group-hover/row:opacity-100 hover:bg-background hover:text-foreground'
                                }`}
                                onClick={() =>
                                  favorites.onToggle?.(buildFavoriteSnapshot(endpoint))
                                }
                              >
                                <Star
                                  className={`size-3.5 ${favorited ? 'fill-current' : ''}`}
                                  aria-hidden="true"
                                />
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="icon-sm"
                                variant="ghost"
                                disabled={favorites.disabled}
                                aria-label={`移除收藏 ${endpoint}`}
                                title="移除收藏"
                                className="xray-row-unfavorite size-6 shrink-0 text-muted-foreground opacity-75 group-hover/row:opacity-100 hover:bg-background hover:text-destructive"
                                onClick={() => favorites.onBatchRemove?.([endpoint])}
                              >
                                <Trash2 className="size-3.5" aria-hidden="true" />
                              </Button>
                            ))}
                          {canShowDelete && removeRow && (
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="destructive-ghost"
                              disabled={removeRow.disabled}
                              aria-label={`删除节点 ${nodeName} 的 ${endpoint} 测速结果`}
                              title="删除结果"
                              className="xray-row-delete size-6 shrink-0"
                              onClick={() => removeRow.run(target, nodeName)}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            </Button>
                          )}
                        </div>
                      ) : (
                        '—'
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
            count={selection.endpoints.size}
            className="xray-bulk-bar"
            countClassName="xray-bulk-count"
            statusMessage={copiedKey === 'bulk-xray-endpoints' ? '已复制所选入口' : ''}
          >
            {selection.retestBatch && (
              <Button
                type="button"
                className="xray-bulk-retest gap-1.5 px-3"
                disabled={selection.retestDisabled}
                focusableWhenDisabled
                onClick={selection.retestBatch}
              >
                <Play data-icon="inline-start" aria-hidden="true" />
                重测 Xray
              </Button>
            )}
            {favorites?.mode === 'toggle' && favorites.onBatchAdd && (
              <Button
                type="button"
                variant="outline"
                className="xray-bulk-favorite gap-1.5 px-2.5"
                disabled={favorites.disabled}
                focusableWhenDisabled
                onClick={() => {
                  const snapshots = [...selection.endpoints].map((ep) => buildFavoriteSnapshot(ep))
                  if (snapshots.length > 0) favorites.onBatchAdd?.(snapshots)
                }}
              >
                <Star data-icon="inline-start" aria-hidden="true" />
                收藏
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              className="xray-bulk-copy gap-1.5 px-2.5"
              onClick={() => copyValue('bulk-xray-endpoints', [...selection.endpoints].join('\n'))}
            >
              {copiedKey === 'bulk-xray-endpoints' ? (
                <Check data-icon="inline-start" className="text-status-ok" aria-hidden="true" />
              ) : (
                <Copy data-icon="inline-start" aria-hidden="true" />
              )}
              {copiedKey === 'bulk-xray-endpoints' ? '已复制' : '复制'}
            </Button>
            {favorites?.mode === 'remove' && favorites.onBatchRemove && (
              <Button
                type="button"
                variant="outline"
                className="xray-bulk-unfavorite gap-1.5 px-2.5 text-destructive hover:text-destructive"
                disabled={favorites.disabled}
                focusableWhenDisabled
                onClick={() => favorites.onBatchRemove?.([...selection.endpoints])}
              >
                <Trash2 data-icon="inline-start" aria-hidden="true" />
                移除收藏
              </Button>
            )}
          </BulkActionBar>
        )}

        {!hasSourceRows &&
          (emptyState ?? (
            <Empty className="xray-results-empty min-h-0">
              <EmptyHeader>
                <EmptyTitle>{emptyTitle}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ))}

        {hasSourceRows && !hasTableRows && (
          <Empty className="xray-filtered-empty min-h-0">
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
        <ProbeStatusBar
          {...statusBar}
          progress={effectiveProgress}
          metrics={footerMetrics}
          countText={footerCountText}
        />
      )}
    </div>
  )
}
