import type {
  CandidateGroup,
  FavoriteXray,
  ProbeEvent,
  ProbeRow,
  ProbeGroup as SavedGroup,
} from '@/desktop/contract'
import { isIpEndpoint } from './xray-targets.ts'

export type ProbeGroup = SavedGroup & {
  items?: { endpoint: string; notes: string[] }[]
}

export type FavoriteRowSnapshot = {
  endpoint: string
  notes: string[]
  xray: FavoriteXray[]
}

export type LiveProbeState = {
  groups: CandidateGroup[]
  cfstRows: Partial<Record<string, ProbeRow>>
  xrayTargets: Partial<Record<string, true>>
  xrayRows: Partial<Record<string, ProbeRow>>
  xrayRounds: number
}

export type CfstSortKey = 'default' | 'latency' | 'speed'
export type XraySortKey = 'default' | 'xray'
export type SortDir = 'asc' | 'desc'
export type TargetTypeFilter = 'all' | 'ip' | 'domain'
export type AvailabilityFilter = 'all' | 'reachable' | 'full'

function endpointParts(endpoint: string) {
  const split = endpoint.lastIndexOf(':')
  const rawHost = endpoint.slice(0, split)
  const ip = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  const port = Number(endpoint.slice(split + 1))
  return { ip, port }
}

function compareCfstRows(a: ProbeRow, b: ProbeRow) {
  const speedDiff = (b.speed ?? -1) - (a.speed ?? -1)
  if (speedDiff !== 0) return speedDiff
  const latencyDiff =
    (a.latency ?? Number.POSITIVE_INFINITY) - (b.latency ?? Number.POSITIVE_INFINITY)
  if (latencyDiff !== 0) return latencyDiff
  const aParts = endpointParts(a.endpoint)
  const bParts = endpointParts(b.endpoint)
  if (aParts.ip !== bParts.ip) return aParts.ip < bParts.ip ? -1 : 1
  return aParts.port - bParts.port
}

function compareXrayRows(a: ProbeRow, b: ProbeRow) {
  const receivedDiff = b.received - a.received
  if (receivedDiff !== 0) return receivedDiff
  const latencyDiff =
    (a.latency ?? Number.POSITIVE_INFINITY) - (b.latency ?? Number.POSITIVE_INFINITY)
  if (latencyDiff !== 0) return latencyDiff
  return a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0
}

export function replaceXrayReading(groups: ProbeGroup[], node: number, row: ProbeRow) {
  return groups.map((group) => {
    if (group.node !== node) return group
    const xray = [...group.xray.filter((current) => current.endpoint !== row.endpoint), row]
    xray.sort(compareXrayRows)
    return { ...group, xray }
  })
}

function compareNullableMetric(
  a: number | null | undefined,
  b: number | null | undefined,
  dir: SortDir,
) {
  if (a == null && b == null) return 0
  if (a == null) return 1
  if (b == null) return -1
  return dir === 'asc' ? a - b : b - a
}

export function applyProbeEvents(
  previous: LiveProbeState | null,
  events: ProbeEvent[],
): LiveProbeState | null {
  let next = previous && { ...previous }
  for (const event of events) {
    if (event.kind === 'candidates') {
      next = {
        groups: event.groups,
        cfstRows: {},
        xrayTargets: {},
        xrayRows: {},
        xrayRounds: 3,
      }
      continue
    }
    if (!next) continue
    // Each affected index is copied at most once per published frame.
    switch (event.kind) {
      case 'cfstBatchDone':
        if (next.cfstRows === previous?.cfstRows) next.cfstRows = { ...next.cfstRows }
        for (const row of event.rows) {
          next.cfstRows[event.default_port + ':' + row.endpoint] = row
        }
        break
      case 'xrayTargets':
        next.xrayRounds = event.rounds
        if (next.xrayTargets === previous?.xrayTargets) next.xrayTargets = { ...next.xrayTargets }
        for (const { node, endpoints } of event.targets) {
          for (const endpoint of endpoints) {
            next.xrayTargets[node + ':' + endpoint] = true
          }
        }
        break
      case 'xrayUpdate':
        if (next.xrayRows === previous?.xrayRows) next.xrayRows = { ...next.xrayRows }
        next.xrayRows[event.node + ':' + event.row.endpoint] = event.row
        break
    }
  }
  return next
}

export function snapshotLiveGroups(live: LiveProbeState): ProbeGroup[] {
  const groups = live.groups.map(({ node, node_name, default_port, items }) => {
    const cfst: ProbeRow[] = []
    const xray: ProbeRow[] = []
    for (const { endpoint } of items) {
      const scan = live.cfstRows[`${default_port}:${endpoint}`]
      if (scan) cfst.push(scan)
      if (node !== null) {
        const retest = live.xrayRows[`${node}:${endpoint}`]
        if (retest && retest.sent >= live.xrayRounds) xray.push(retest)
      }
    }
    cfst.sort(compareCfstRows)
    xray.sort(compareXrayRows)
    return { node, node_name, cfst, xray }
  })
  return groups.some(({ cfst, xray }) => cfst.length > 0 || xray.length > 0) ? groups : []
}

export type RowProbe = {
  kind: 'xray'
  endpoint: string
  node: number
}

export type RowProbeUpdate = {
  message?: string
  error?: boolean
}

export type RowProbeUpdates = Partial<Record<string, RowProbeUpdate>>

export function rowProbeKey({ kind, endpoint, node }: RowProbe) {
  return `${node}:${endpoint}:${kind}`
}

type CfstRow = ProbeRow & { archive_port?: number }

export function cfstRowKey({ archive_port, endpoint }: CfstRow) {
  return archive_port === undefined ? endpoint : `${archive_port}/${endpoint}`
}

export function collectSelectedCfstRows(
  selectedKeys: ReadonlySet<string>,
  sortedRows: CfstRow[],
  sourceRows: CfstRow[],
) {
  if (selectedKeys.size === 0) return []
  const remaining = new Set(selectedKeys)
  const selected = sortedRows.filter((row) => remaining.delete(cfstRowKey(row)))
  // Keep selections that are hidden by the current filters.
  if (remaining.size > 0) {
    selected.push(...sourceRows.filter((row) => remaining.delete(cfstRowKey(row))))
  }
  return selected
}

export function formatCfstCsv(rows: CfstRow[]) {
  function escapeCell(value: string | number | null | undefined) {
    const text = String(value ?? '')
    return /[,"\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }

  const lines = rows.map((row) => {
    const { ip, port } = endpointParts(row.endpoint)
    return [ip, port, row.colo, row.latency, row.loss, row.speed, row.notes.join(' · ')]
      .map(escapeCell)
      .join(',')
  })
  return ['IP,实际端口,COLO,延迟 (ms),丢包率,下载速度 (MB/s),备注', ...lines, ''].join('\r\n')
}

export function projectCfstResults(
  groups: ProbeGroup[] | undefined,
  live: LiveProbeState | undefined,
) {
  const source = live ? snapshotLiveGroups(live) : (groups ?? [])
  const rows = source.flatMap(({ node, cfst, archive_port }): CfstRow[] =>
    node !== null
      ? []
      : archive_port === undefined
        ? cfst
        : cfst.map((row) => ({ ...row, archive_port })),
  )

  const coloCounts = new Map<string, number>()
  let bestKey: string | null = null
  let bestLatency = Number.POSITIVE_INFINITY
  let bestColo: string | null = null
  let zeroLossCount = 0

  for (const row of rows) {
    if (row.colo) coloCounts.set(row.colo, (coloCounts.get(row.colo) ?? 0) + 1)
    if (row.received === row.sent) zeroLossCount += 1
    if (row.latency != null && row.latency < bestLatency) {
      bestLatency = row.latency
      bestKey = cfstRowKey(row)
      bestColo = row.colo
    }
  }

  return {
    isLive: Boolean(live),
    rows,
    hasSourceRows: rows.length > 0,
    coloCounts,
    bestKey,
    bestLatency,
    bestColo,
    zeroLossCount,
  }
}

export function filterCfstResults(
  model: ReturnType<typeof projectCfstResults>,
  search: string,
  coloFilter: string | null,
  zeroLossOnly: boolean,
  showDownload: boolean,
  sort: { key: CfstSortKey; dir: SortDir },
) {
  const { isLive, rows, coloCounts } = model
  const effectiveColoFilter =
    coloFilter && !isLive && !coloCounts.has(coloFilter) ? null : coloFilter
  const normalizedQuery = search.trim().toLowerCase()
  const filteredRows = rows.filter((row) => {
    if (effectiveColoFilter && row.colo !== effectiveColoFilter) return false
    if (zeroLossOnly && row.received !== row.sent) return false
    if (normalizedQuery) {
      const hay = `${row.endpoint} ${row.colo ?? ''} ${row.notes.join(' ')}`.toLowerCase()
      if (!hay.includes(normalizedQuery)) return false
    }
    return true
  })

  const effectiveSortKey: CfstSortKey = sort.key === 'speed' && !showDownload ? 'default' : sort.key

  const sortedRows =
    effectiveSortKey === 'default'
      ? filteredRows
      : [...filteredRows].sort((a, b) => {
          const metricDiff =
            effectiveSortKey === 'latency'
              ? compareNullableMetric(a.latency, b.latency, sort.dir)
              : compareNullableMetric(a.speed, b.speed, sort.dir)
          if (metricDiff !== 0) return metricDiff
          return a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0
        })

  const visibleSelectable = [...new Set(sortedRows.map(cfstRowKey))]

  return {
    sortedRows,
    effectiveColoFilter,
    effectiveSortKey,
    hasActiveFilter: Boolean(normalizedQuery || effectiveColoFilter || zeroLossOnly),
    visibleSelectable,
  }
}

export type XrayResolvedRow = {
  key: string
  node: number
  nodeName: string
  nodeFingerprint?: string
  endpoint: string
  isIp: boolean
  notes: string[]
  row?: ProbeRow
  testing: boolean
}

export function projectXrayResults(
  groups: ProbeGroup[] | undefined,
  live: LiveProbeState | undefined,
) {
  const nodeNames = new Map<number, string>()
  const nodeEntries: { node: number; name: string }[] = []
  const rows: XrayResolvedRow[] = []
  const xrayByEndpoint = new Map<string, FavoriteXray[]>()
  const notesByEndpoint = new Map<string, string[]>()

  if (live) {
    for (const group of live.groups) {
      if (group.node === null || group.items.length === 0) continue
      const node = group.node
      const nodeName = group.node_name ?? `#${node}`
      if (!nodeNames.has(node)) {
        nodeNames.set(node, nodeName)
        nodeEntries.push({ node, name: nodeName })
      }
      for (const item of group.items) {
        const key = `${node}:${item.endpoint}`
        const row = live.xrayRows[key]
        const testing = (row?.sent ?? 0) < live.xrayRounds && Boolean(row || live.xrayTargets[key])
        const notes = row?.notes.length ? row.notes : item.notes
        if (notes.length && !notesByEndpoint.has(item.endpoint)) {
          notesByEndpoint.set(item.endpoint, notes)
        }
        rows.push({
          key,
          node,
          nodeName,
          endpoint: item.endpoint,
          isIp: isIpEndpoint(item.endpoint),
          notes,
          row,
          testing,
        })
      }
    }
  } else {
    for (const group of groups ?? []) {
      if (group.node === null || (!group.xray.length && !group.items?.length)) continue
      const node = group.node
      const nodeName = group.node_name ?? `#${node}`
      if (!nodeNames.has(node)) {
        nodeNames.set(node, nodeName)
        nodeEntries.push({ node, name: nodeName })
      }
      const readings = new Map(group.xray.map((row) => [row.endpoint, row]))
      const itemMeta = new Map((group.items ?? []).map((item) => [item.endpoint, item]))
      const endpoints = Array.from(
        new Set([
          ...group.xray.map((r) => r.endpoint),
          ...(group.items ?? []).map((i) => i.endpoint),
        ]),
      )
      for (const endpoint of endpoints) {
        const row = readings.get(endpoint)
        const item = itemMeta.get(endpoint)
        const notes = item?.notes.length ? item.notes : (row?.notes ?? [])
        if (notes.length && !notesByEndpoint.has(endpoint)) {
          notesByEndpoint.set(endpoint, notes)
        }
        if (row && group.node_fingerprint) {
          const list = xrayByEndpoint.get(endpoint) ?? []
          list.push({
            nodeName: group.node_name,
            nodeFingerprint: group.node_fingerprint,
            row,
          })
          xrayByEndpoint.set(endpoint, list)
        }
        rows.push({
          key: `${node}:${endpoint}`,
          node,
          nodeName,
          nodeFingerprint: group.node_fingerprint,
          endpoint,
          isIp: isIpEndpoint(endpoint),
          notes,
          row,
          testing: false,
        })
      }
    }
  }

  let checkedCount = 0
  let reachableCount = 0
  let fullPassCount = 0
  let bestLatency = Number.POSITIVE_INFINITY
  let minBound = Number.POSITIVE_INFINITY
  let maxBound = Number.NEGATIVE_INFINITY
  let hasIp = false
  let hasDomain = false

  for (const item of rows) {
    if (item.isIp) hasIp = true
    else hasDomain = true
    const reading = item.row
    if (reading && !item.testing) {
      checkedCount += 1
    }
    if (reading && reading.received > 0) {
      reachableCount += 1
      if (reading.sent > 0 && reading.received === reading.sent) {
        fullPassCount += 1
      }
      if (reading.latency != null) {
        bestLatency = Math.min(bestLatency, reading.latency)
        minBound = Math.min(minBound, reading.latency_min ?? reading.latency)
        maxBound = Math.max(maxBound, reading.latency_max ?? reading.latency)
      }
    }
  }

  if (!Number.isFinite(minBound)) minBound = 0
  if (!Number.isFinite(maxBound)) maxBound = 100

  function buildFavoriteSnapshot(endpoint: string): FavoriteRowSnapshot {
    return {
      endpoint,
      notes: notesByEndpoint.get(endpoint) ?? [],
      xray: xrayByEndpoint.get(endpoint) ?? [],
    }
  }

  return {
    isLive: Boolean(live),
    hasMultiNode: nodeEntries.length > 1,
    rows,
    hasSourceRows: rows.length > 0,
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
  }
}

export function filterXrayResults(
  model: ReturnType<typeof projectXrayResults>,
  {
    search,
    typeFilter,
    nodeFilter,
    availabilityFilter,
    sort,
  }: {
    search: string
    typeFilter: TargetTypeFilter
    nodeFilter: number | null
    availabilityFilter: AvailabilityFilter
    sort: { key: XraySortKey; dir: SortDir }
  },
) {
  const { rows, nodeEntries, hasIp, hasDomain } = model
  const effectiveTypeFilter: TargetTypeFilter =
    typeFilter !== 'all' && !(hasIp && hasDomain) ? 'all' : typeFilter
  const effectiveNodeFilter =
    nodeFilter !== null && !nodeEntries.some((entry) => entry.node === nodeFilter)
      ? null
      : nodeFilter
  const normalizedQuery = search.trim().toLowerCase()

  const filtered = rows.filter((item) => {
    if (effectiveTypeFilter === 'ip' && !item.isIp) return false
    if (effectiveTypeFilter === 'domain' && item.isIp) return false
    if (effectiveNodeFilter !== null && item.node !== effectiveNodeFilter) return false
    if (availabilityFilter === 'reachable' && !(item.row && item.row.received > 0)) return false
    if (
      availabilityFilter === 'full' &&
      !(item.row && item.row.sent > 0 && item.row.received === item.row.sent)
    ) {
      return false
    }
    if (normalizedQuery) {
      const hay = `${item.endpoint} ${item.nodeName} ${item.notes.join(' ')}`.toLowerCase()
      if (!hay.includes(normalizedQuery)) return false
    }
    return true
  })

  const sortedRows = [...filtered].sort((a, b) => {
    const aHas = a.row ? 0 : a.testing ? 1 : 2
    const bHas = b.row ? 0 : b.testing ? 1 : 2
    if (aHas !== bHas) return aHas - bHas

    if (sort.key === 'xray' && a.row && b.row) {
      const latDiff = compareNullableMetric(a.row.latency, b.row.latency, sort.dir)
      if (latDiff !== 0) return latDiff
    }

    if (a.row && b.row) {
      const cmp = compareXrayRows(a.row, b.row)
      if (cmp !== 0) return cmp
    } else {
      const epCmp = a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0
      if (epCmp !== 0) return epCmp
    }
    return a.node - b.node
  })

  const visibleSelectable: string[] = []
  const seenEndpoints = new Set<string>()
  const tableRows = sortedRows.map((item) => {
    const isFirstForEndpoint = !seenEndpoints.has(item.endpoint)
    if (isFirstForEndpoint) {
      seenEndpoints.add(item.endpoint)
      visibleSelectable.push(item.endpoint)
    }
    return { item, isFirstForEndpoint }
  })

  return {
    tableRows,
    effectiveTypeFilter,
    effectiveNodeFilter,
    hasActiveFilter: Boolean(
      normalizedQuery ||
      effectiveTypeFilter !== 'all' ||
      effectiveNodeFilter !== null ||
      availabilityFilter !== 'all',
    ),
    visibleSelectable,
  }
}
