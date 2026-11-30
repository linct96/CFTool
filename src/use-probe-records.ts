import { useState } from 'react'
import type { HistoryDetail, HistoryEntry, ProbeGroup, ProbeRow } from '@/desktop/contract'
import { replaceXrayReading } from '@/result-model'

type Current = {
  historyId: string | null
  settings: Record<string, string>
  completed?: boolean
}
type Replay = { entry: HistoryEntry; detail: Omit<HistoryDetail, 'groups'> }
type State = {
  current: Current | null
  replay: Replay | null
  groups: Partial<Record<string, ProbeGroup[]>>
}
type Result = Current & { groups: ProbeGroup[] }
const currentKey = (record: Current) => record.historyId ?? 'detached'

function resultOf(state: State): Result | null {
  return (
    state.current && { ...state.current, groups: state.groups[currentKey(state.current)] ?? [] }
  )
}

function retain(state: State): State {
  const groups: State['groups'] = {}
  if (state.current) {
    const key = currentKey(state.current)
    groups[key] = state.groups[key]
  }
  if (state.replay) {
    const key = state.replay.entry.id
    groups[key] = state.groups[key]
  }
  return { ...state, groups }
}

export function useProbeRecords() {
  const [state, set] = useState<State>({ current: null, replay: null, groups: {} })

  function setResult(change: Result | null | ((prev: Result | null) => Result | null)) {
    set((previous) => {
      const value = typeof change === 'function' ? change(resultOf(previous)) : change
      if (!value) return retain({ ...previous, current: null })
      const { groups, ...current } = value
      return retain({
        ...previous,
        current,
        groups: { ...previous.groups, [currentKey(current)]: groups },
      })
    })
  }

  function setHistory(value: { entry: HistoryEntry; detail: HistoryDetail } | null) {
    set((previous) => {
      if (!value) return retain({ ...previous, replay: null })
      const { groups, ...detail } = value.detail
      const id = value.entry.id
      const completed = detail.status === 'completed'
      const current =
        previous.current?.historyId === id
          ? {
              ...previous.current,
              completed,
            }
          : previous.current
      return retain({
        current,
        replay: { entry: value.entry, detail },
        groups: { ...previous.groups, [id]: groups },
      })
    })
  }

  function replaceXrayRow(id: string, node: number, row: ProbeRow) {
    set((previous) => {
      const groups = previous.groups[id]
      if (!groups) return previous
      return {
        ...previous,
        groups: { ...previous.groups, [id]: replaceXrayReading(groups, node, row) },
      }
    })
  }

  function replaceSavedGroups(id: string, groups: ProbeGroup[]) {
    set((previous) =>
      previous.groups[id]
        ? { ...previous, groups: { ...previous.groups, [id]: groups } }
        : previous,
    )
  }

  function deleted(id: string) {
    set((previous) =>
      retain({
        ...previous,
        replay: previous.replay?.entry.id === id ? null : previous.replay,
        ...(previous.current?.historyId === id
          ? {
              current: { ...previous.current, historyId: null },
              groups: { ...previous.groups, detached: previous.groups[id] },
            }
          : {}),
      }),
    )
  }

  const replay = state.replay
  const history = replay && {
    entry: replay.entry,
    detail: { ...replay.detail, groups: state.groups[replay.entry.id] ?? [] },
  }

  return {
    history,
    result: resultOf(state),
    setHistory,
    setResult,
    replaceXrayRow,
    replaceSavedGroups,
    deleted,
  }
}
