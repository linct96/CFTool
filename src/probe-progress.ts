import type { ProbeEvent, ProbeStage } from '@/desktop/contract'
import { applyProbeEvents, snapshotLiveGroups } from '@/result-model'
import type { LiveProbeState } from '@/result-model'
import type { OperationSession } from '@/use-operation'

export function openProbeProgress(
  session: OperationSession,
  id: string,
  options: {
    labels: Record<ProbeStage, string>
    status: (message: string) => void
    ratio: (progress: [number, number] | null) => void
    publish?: (live: LiveProbeState) => void
    checkpoint?: (pausable: boolean) => void
    started?: () => void
    subscriptionLabel?: string
  },
) {
  let latest: LiveProbeState | null = null,
    historyId: string | null = null
  let hasRecord = false,
    failed = false,
    closed = false,
    frame: number | undefined
  const pending: ProbeEvent[] = []
  function reduce() {
    if (pending.length) {
      latest = applyProbeEvents(latest, pending)
      pending.length = 0
    }
    return latest
  }
  const progress = session.channel<ProbeEvent>(id, (event) => {
    if (closed) return
    if (event.kind === 'routeWarning') {
      options.status('等待确认网络提示…')
      return
    }
    if (event.kind === 'stage') {
      const { stage, progress: counts } = event
      const mayPause =
        stage === 'cfst' ||
        stage === 'preparingXray' ||
        stage === 'xray' ||
        stage === 'savingResults'
      hasRecord ||= mayPause
      failed = stage === 'failed'
      options.checkpoint?.(mayPause)
      options.ratio(counts)
      const label = options.labels[stage]
      options.status(counts ? label + ' · ' + counts[0] + '/' + counts[1] : label)
      return
    }
    if (event.kind === 'subscription') {
      options.status(`正在获取${options.subscriptionLabel ?? ''}订阅（第 ${event.line} 行）`)
      return
    }
    if (event.kind === 'candidates') {
      historyId = event.history_id
      options.started?.()
    }
    pending.push(event)
    // Hidden WebViews can suspend animation frames; bound the queue without dropping results.
    if (pending.length >= 128) reduce()
    if (frame === undefined && options.publish)
      frame = requestAnimationFrame(() => {
        frame = undefined
        const value = reduce()
        if (value && !closed) options.publish?.(value)
      })
  })
  return {
    progress,
    hasRecord: () => hasRecord,
    failed: () => failed,
    historyId: () => historyId,
    snapshot: () => {
      const value = reduce()
      return value ? snapshotLiveGroups(value) : []
    },
    close: () => {
      closed = true
      if (frame !== undefined) cancelAnimationFrame(frame)
      pending.length = 0
    },
  }
}
