export type ProbeRow = {
  endpoint: string
  sent: number
  received: number
  loss: number
  latency: number | null
  latency_min: number | null
  latency_max: number | null
  speed: number | null
  colo: string | null
  notes: string[]
}

export type ProbeGroup = {
  node: number | null
  node_name?: string
  archive_port?: number
  cfst: ProbeRow[]
  xray: ProbeRow[]
  node_fingerprint?: string
}

export type CandidateItem = {
  endpoint: string
  notes: string[]
}

export type CandidateGroup = {
  node: number | null
  node_name?: string
  default_port: number
  items: CandidateItem[]
}

export type ProbeStage =
  | 'checkingNetwork'
  | 'preparingTask'
  | 'cfst'
  | 'preparingXray'
  | 'xray'
  | 'savingResults'
  | 'completed'
  | 'paused'
  | 'failed'

export type ProbeEvent =
  | { kind: 'stage'; stage: ProbeStage; progress: [number, number] | null }
  | { kind: 'subscription'; line: number }
  | { kind: 'routeWarning'; message: string }
  | { kind: 'candidates'; history_id: string; groups: CandidateGroup[] }
  | { kind: 'cfstBatchStart'; default_port: number; endpoints: string[] }
  | { kind: 'cfstBatchDone'; default_port: number; endpoints: string[]; rows: ProbeRow[] }
  | { kind: 'xrayTargets'; targets: { node: number; endpoints: string[] }[]; rounds: number }
  | { kind: 'xrayUpdate'; node: number; row: ProbeRow }

export type FavoriteXray = {
  nodeFingerprint: string
  nodeName?: string
  row: ProbeRow
}

export type FavoriteEntry = {
  endpoint: string
  notes: string[]
  xray: FavoriteXray[]
  savedAt: number
}

export type HistoryKind = 'cfst' | 'xray'
export type HistoryStatus = 'interrupted' | 'paused' | 'failed' | 'completed' | 'archived'
export type HistoryEntry = {
  id: string
  kind: HistoryKind
  startedAt: number
  status: HistoryStatus
}
export type HistoryDetail = {
  kind: HistoryKind
  status: HistoryStatus
  settings: Record<string, string>
  groups: ProbeGroup[]
  download: boolean
  rounds: number
  cfstProgress: [number, number]
  xrayProgress: [number, number] | null
}
export type EngineStatus = {
  current: string
  downloaded: boolean
  hasDownload: boolean
  latest: string | null
  updateAvailable: boolean
}

export type RowEvent = { kind: 'routeWarning' | 'progress'; message: string }
export type Accepted = { kind: 'accepted' }
export type CfstInputGroup = { id: string; name: string; ips: string }

export type CfstInputGroups = { activeId: string; groups: CfstInputGroup[] }

export type CfstCandidateInput = {
  ips: string
  candidateLimit: number
  ports: { fixed: number | null; protocol: 'http' | 'https' }
}

export type CfstCandidatePreview = {
  direct: number
  ipv4Cidr: string
  ipv6Cidr: string
  subscriptions: { line: number; valid: number }[]
  issues: { line: number; message: string }[]
  issueCount: number
  total: number | null
  previewId: string | null
}
