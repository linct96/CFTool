import { cn } from 'cn'
import { Fragment } from 'react'

export type ProbeBarTone = 'idle' | 'preparing' | 'running' | 'completed' | 'paused' | 'failed'

export type ProbeStatusMetric = {
  id: string
  label: string
  value: string
  pill?: boolean
  flashKey?: string
  ratioPct?: number
  hideCompact?: boolean
}

export type ProbeStatusBarConfig = {
  tone: ProbeBarTone
  statusText: string
  progress?: [number, number] | null
  fallbackBadge: string
  className?: string
}

export type ProbeStatusBarProps = ProbeStatusBarConfig & {
  metrics?: ProbeStatusMetric[]
  countText?: string
}

const coreToneClass: Record<ProbeBarTone, string> = {
  idle: 'bg-muted-foreground/60',
  preparing: 'bg-dot-status-working',
  running: 'bg-dot-status-working',
  completed: 'bg-status-ok',
  paused: 'bg-status-warn',
  failed: 'bg-destructive',
}

function ratioToneClass(ratioPct: number) {
  if (ratioPct >= 50) return 'bg-status-ok'
  if (ratioPct > 0) return 'bg-status-warn'
  return 'bg-destructive'
}

export function ProbeStatusBar({
  tone,
  statusText,
  progress,
  fallbackBadge,
  className,
  metrics,
  countText,
}: ProbeStatusBarProps) {
  const hasDeterminate = Boolean(progress && progress[1] > 0)
  const doneCount = hasDeterminate ? progress![0] : 0
  const totalCount = hasDeterminate ? progress![1] : 0
  const pct = hasDeterminate ? Math.min(100, Math.round((doneCount / totalCount) * 100)) : 0
  const indeterminate = tone === 'preparing' || (tone === 'running' && !hasDeterminate)

  const showRatio = hasDeterminate && (tone === 'running' || tone === 'paused' || tone === 'failed')
  const displayStatus = showRatio ? statusText.replace(/\s*·\s*\d+\/\d+$/, '') : statusText

  const seamFillClass = indeterminate
    ? 'absolute top-0 h-full w-[28%] bg-dot-status-working'
    : tone === 'running'
      ? 'relative h-full bg-dot-status-working transition-[width] duration-250 ease-out'
      : tone === 'completed'
        ? 'h-full w-full bg-status-ok/75 transition-colors duration-200'
        : tone === 'paused'
          ? 'h-full bg-status-warn/85 transition-[width] duration-250 ease-out'
          : tone === 'failed'
            ? 'h-full bg-destructive/80 transition-[width] duration-250 ease-out'
            : 'h-full w-0'

  const seamFillStyle = indeterminate
    ? undefined
    : tone === 'running'
      ? { width: `${pct}%` }
      : tone === 'paused' || tone === 'failed'
        ? { width: `${hasDeterminate ? pct : 100}%` }
        : undefined

  return (
    <footer
      className={cn(
        'probe-status-bar relative flex h-9 shrink-0 items-center justify-between gap-3 border-t border-border bg-sidebar px-4 text-xs text-app-muted-foreground',
        className,
      )}
      data-state={tone}
    >
      <div
        className={cn(
          'probe-status-seam pointer-events-none absolute inset-x-0 -top-px h-0.5 overflow-hidden transition-opacity duration-200',
          tone === 'idle' ? 'opacity-0' : 'opacity-100',
        )}
        aria-hidden="true"
      >
        <div
          className={cn('probe-status-seam-fill', seamFillClass)}
          data-indeterminate={String(indeterminate)}
          style={seamFillStyle}
        />
      </div>

      <output className="probe-status-output flex min-w-0 items-center gap-2">
        <span
          className="probe-radar-dot relative inline-flex size-3 shrink-0 items-center justify-center"
          aria-hidden="true"
        >
          <span className="probe-radar-ring absolute size-1.5 rounded-full bg-dot-status-working opacity-0" />
          <span
            className={cn(
              'probe-radar-core relative size-1.5 rounded-full transition-colors duration-200',
              coreToneClass[tone],
            )}
          />
        </span>
        <span
          className={cn(
            'probe-status-text truncate',
            tone === 'idle' ? 'text-app-muted-foreground' : 'font-medium text-foreground',
          )}
          title={statusText}
        >
          {displayStatus}
        </span>
        {showRatio && (
          <span className="probe-status-ratio shrink-0 font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
            {doneCount} / {totalCount} · {pct}%
          </span>
        )}
      </output>

      <div className="probe-status-metrics flex shrink-0 items-center gap-2.5">
        {metrics && metrics.length > 0 ? (
          <>
            {metrics.map((metric, index) => (
              <Fragment key={metric.id}>
                {index > 0 && (
                  <span
                    className={cn(
                      'probe-status-divider h-3 w-px shrink-0 bg-border',
                      metric.hideCompact ? 'hidden sm:block' : '',
                    )}
                    aria-hidden="true"
                  />
                )}
                <span
                  className={cn(
                    'probe-status-metric inline-flex items-center gap-1.5 text-[0.6875rem] whitespace-nowrap text-muted-foreground',
                    metric.hideCompact ? 'hidden sm:inline-flex' : '',
                  )}
                >
                  <span className="probe-status-metric-label">{metric.label}</span>
                  {metric.pill ? (
                    <span
                      key={metric.flashKey ?? 'static'}
                      className={cn(
                        'probe-status-pill inline-flex h-5 items-center rounded-sm bg-status-ok-surface px-1.5 font-mono text-[0.6875rem] font-semibold text-status-ok tabular-nums',
                        metric.flashKey && metric.flashKey !== 'static' ? 'probe-metric-flash' : '',
                      )}
                    >
                      {metric.value}
                    </span>
                  ) : metric.ratioPct !== undefined ? (
                    <>
                      <span
                        className="probe-status-minibar inline-flex h-1 w-5.5 overflow-hidden rounded-full border border-border bg-muted"
                        aria-hidden="true"
                      >
                        <span
                          className={cn(
                            'probe-status-minibar-fill h-full rounded-full transition-[width] duration-250 ease-out',
                            ratioToneClass(metric.ratioPct),
                          )}
                          style={{ width: `${Math.max(0, Math.min(100, metric.ratioPct))}%` }}
                        />
                      </span>
                      <span className="probe-status-metric-value font-mono font-semibold text-foreground tabular-nums">
                        {metric.value}
                      </span>
                    </>
                  ) : (
                    <span className="probe-status-metric-value font-mono font-semibold text-foreground tabular-nums">
                      {metric.value}
                    </span>
                  )}
                </span>
              </Fragment>
            ))}
            {countText && (
              <>
                <span
                  className="probe-status-divider hidden h-3 w-px shrink-0 bg-border sm:block"
                  aria-hidden="true"
                />
                <span className="probe-status-count hidden font-mono text-[0.6875rem] text-muted-foreground tabular-nums sm:inline">
                  {countText}
                </span>
              </>
            )}
          </>
        ) : (
          <span className="probe-status-badge shrink-0 font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
            {fallbackBadge}
          </span>
        )}
      </div>
    </footer>
  )
}
