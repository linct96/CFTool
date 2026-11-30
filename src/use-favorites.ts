import { api } from '@/desktop/api'
import { createQueue } from '@/write-queue'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ProbeGroup } from '@/result-model'
import type { FavoriteEntry, ProbeRow } from '@/desktop/contract'

export type FavoritesStatus = {
  state: 'loading' | 'ready' | 'load-error' | 'save-error'
  message: string
}

export type FavoriteNodeMeta = {
  fingerprint: string
  name?: string
}

export function favoriteEntriesToGroups(entries: FavoriteEntry[]): {
  groups: ProbeGroup[]
  nodeMeta: Map<number, FavoriteNodeMeta>
} {
  if (entries.length === 0) {
    return { groups: [], nodeMeta: new Map() }
  }

  const nodeOrder: string[] = []
  const nodeMetaByKey = new Map<string, FavoriteNodeMeta>()
  const nodeItems = new Map<string, NonNullable<ProbeGroup['items']>>()
  const nodeXrayRows = new Map<string, ProbeRow[]>()
  const unverifiedItems: NonNullable<ProbeGroup['items']> = []

  for (const entry of entries) {
    if (entry.xray.length === 0) {
      unverifiedItems.push({ endpoint: entry.endpoint, notes: entry.notes })
      continue
    }
    entry.xray.forEach((slot) => {
      const key = slot.nodeFingerprint
      if (!nodeMetaByKey.has(key)) {
        nodeOrder.push(key)
        nodeMetaByKey.set(key, {
          fingerprint: slot.nodeFingerprint,
          name: slot.nodeName,
        })
        nodeItems.set(key, [])
        nodeXrayRows.set(key, [])
      }
      nodeItems.get(key)?.push({ endpoint: entry.endpoint, notes: entry.notes })
      nodeXrayRows.get(key)?.push(slot.row)
    })
  }

  const groups: ProbeGroup[] = []
  const nodeMeta = new Map<number, FavoriteNodeMeta>()

  if (nodeOrder.length === 0) {
    groups.push({
      node: 1,
      cfst: [],
      xray: [],
      items: unverifiedItems,
    })
    return { groups, nodeMeta }
  }

  nodeOrder.forEach((key, index) => {
    const nodeNum = index + 1
    const meta = nodeMetaByKey.get(key)
    if (meta) nodeMeta.set(nodeNum, meta)
    const items = [...(nodeItems.get(key) ?? []), ...(index === 0 ? unverifiedItems : [])]
    groups.push({
      node: nodeNum,
      node_name: meta?.name,
      node_fingerprint: meta?.fingerprint,
      cfst: [],
      xray: nodeXrayRows.get(key) ?? [],
      items,
    })
  })

  return { groups, nodeMeta }
}

export function useFavorites(desktop: boolean) {
  const [entries, setEntries] = useState<FavoriteEntry[]>([])
  const [status, setStatus] = useState<FavoritesStatus>(
    desktop ? { state: 'loading', message: '正在读取收藏列表…' } : { state: 'ready', message: '' },
  )
  const [enqueue] = useState(createQueue)
  const reload = useCallback(
    () =>
      enqueue(async () => {
        if (!desktop) return []
        try {
          const loaded = await api.load_favorites()
          setEntries(loaded)
          setStatus({ state: 'ready', message: '' })
          return loaded
        } catch (err) {
          setStatus({ state: 'load-error', message: '读取收藏失败：' + String(err) })
          throw err
        }
      }),
    [desktop, enqueue],
  )
  useEffect(() => {
    if (desktop) void reload().catch(() => {})
  }, [desktop, reload])

  function mutate<T extends FavoriteEntry[] | null>(action: () => Promise<T>) {
    return enqueue(async () => {
      try {
        const result = await action()
        const loaded = result ?? (await api.load_favorites())
        setEntries(loaded)
        setStatus({ state: 'ready', message: '' })
        return result
      } catch (err) {
        // A stopped or failed probe may already have committed some endpoints.
        try {
          setEntries(await api.load_favorites())
          setStatus({ state: 'save-error', message: String(err) })
        } catch (cause) {
          setStatus({ state: 'load-error', message: String(cause) })
        }
        throw err
      }
    })
  }
  function upsert(incoming: FavoriteEntry[]) {
    if (!desktop) {
      setEntries((current) => {
        const items = new Map(current.map((entry) => [entry.endpoint, entry]))
        const added = new Set<string>()
        for (const entry of incoming) {
          const prior = items.get(entry.endpoint)
          if (!prior) added.add(entry.endpoint)
          items.set(
            entry.endpoint,
            prior
              ? {
                  ...prior,
                  savedAt: entry.savedAt,
                  notes: entry.notes.length ? entry.notes : prior.notes,
                  xray: entry.xray.length ? entry.xray : prior.xray,
                }
              : entry,
          )
        }
        return [...added, ...current.map((entry) => entry.endpoint)].flatMap(
          (key) => items.get(key) ?? [],
        )
      })
      return Promise.resolve()
    }
    return mutate(() => api.upsert_favorites({ entries: incoming }))
  }
  function remove(endpoints: string[]) {
    if (!desktop) {
      setEntries((current) => current.filter((e) => !endpoints.includes(e.endpoint)))
      return Promise.resolve()
    }
    return mutate(() => api.remove_favorites({ endpoints }))
  }
  const endpointSet = useMemo(() => new Set(entries.map((entry) => entry.endpoint)), [entries])
  const blocked = status.state === 'loading' || status.state === 'load-error'

  return {
    entries,
    endpointSet,
    status,
    blocked,
    reload,
    upsert,
    remove,
    mutate,
  }
}

export type FavoritesController = ReturnType<typeof useFavorites>
