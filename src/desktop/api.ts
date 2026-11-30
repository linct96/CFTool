import { Channel, invoke } from '@tauri-apps/api/core'
import type {
  Accepted,
  CfstCandidateInput,
  CfstCandidatePreview,
  CfstInputGroups,
  EngineStatus,
  FavoriteEntry,
  HistoryDetail,
  HistoryEntry,
  HistoryKind,
  ProbeEvent,
  ProbeGroup,
  ProbeRow,
  RowEvent,
} from './contract'

type Run<TEvent> = { operationId: string; progress: Channel<Accepted | TEvent> }
type Round = Run<ProbeEvent>
type Row = Run<RowEvent>
type Report = { id: string; groups: ProbeGroup[] } | null
type Settings = Record<string, string>
type EngineKind = 'cfst' | 'xray'
type Id = { id: string }

export function taskChannel<TEvent>(receive: (event: TEvent | Accepted) => void) {
  return new Channel(receive)
}

export const api = {
  watchClose: (notify: () => void) =>
    invoke<void>('watch_close', { channel: new Channel<null>(notify) }),
  finishClose: () => invoke<void>('finish_close'),
  load_cfst_input_groups: () => invoke<CfstInputGroups>('load_cfst_input_groups'),
  load_vless_nodes: () => invoke<string | null>('load_vless_nodes'),
  load_xray_targets: () => invoke<string | null>('load_xray_targets'),
  save_cfst_input_groups: (groups: CfstInputGroups) =>
    invoke<void>('save_cfst_input_groups', { groups }),
  save_vless_nodes: (nodes: string) => invoke<void>('save_vless_nodes', { nodes }),
  save_xray_targets: (targets: string) => invoke<void>('save_xray_targets', { targets }),
  import_ip_subscription: (args: { body: string }) =>
    invoke<string[]>('import_ip_subscription', args),
  load_cfst_settings: () => invoke<unknown>('load_cfst_settings'),
  save_cfst_settings: (args: { settings: string }) => invoke<void>('save_cfst_settings', args),
  load_xray_settings: () => invoke<unknown>('load_xray_settings'),
  save_xray_settings: (args: { settings: string }) => invoke<void>('save_xray_settings', args),
  engine_update: (args: {
    engine: EngineKind
    action: 'status' | 'check' | 'install' | 'restore'
    expected?: string
  }) => invoke<EngineStatus>('engine_update', args),
  list_probe_history: (args?: { kind?: HistoryKind }) =>
    invoke<HistoryEntry[]>('list_probe_history', args ?? {}),
  read_probe_history: (args: Id & { kind?: HistoryKind }) =>
    invoke<HistoryDetail>('read_probe_history', args),
  delete_probe_history: (args: Id) => invoke<void>('delete_probe_history', args),
  delete_xray_result: (args: Id & { endpoint: string; node: number }) =>
    invoke<ProbeGroup[]>('delete_xray_result', args),
  load_favorites: () => invoke<FavoriteEntry[]>('load_favorites'),
  upsert_favorites: (args: { entries: FavoriteEntry[] }) =>
    invoke<FavoriteEntry[]>('upsert_favorites', args),
  remove_favorites: (args: { endpoints: string[] }) =>
    invoke<FavoriteEntry[]>('remove_favorites', args),
  check_cfst_candidates: (input: CfstCandidateInput) =>
    invoke<CfstCandidatePreview>('check_cfst_candidates', { input }),
  run_probe: ({
    request,
    ...task
  }: Round & {
    request: CfstCandidateInput & { settings: Settings }
    previewId?: string
  }) => invoke<Report>('run_probe', { ...task, request: JSON.stringify(request) }),
  run_xray_probe: (args: Round & { targets: string; nodes: string; settings: Settings }) =>
    invoke<Report>('run_xray_probe', args),
  rerun_xray_probe: (
    args: Round & Id & { endpoints: string[]; nodes: string; settings: Settings },
  ) => invoke<Report>('rerun_xray_probe', args),
  resume_probe: (args: Round & Id & { nodes: string }) =>
    invoke<ProbeGroup[] | null>('resume_probe', args),
  retest_history_cfst: (args: Row & Id & { endpoint: string; download: boolean }) =>
    invoke<{ groups: ProbeGroup[] | null } | null>('retest_history_cfst', args),
  retest_history_xray: (
    args: Row & {
      request: Id & { endpoint: string; node: number; nodes: string; settings: Settings }
    },
  ) => invoke<ProbeRow | null>('retest_history_xray', args),
  run_favorites_xray: (args: Round & { endpoints: string[]; nodes: string; settings: Settings }) =>
    invoke<FavoriteEntry[] | null>('run_favorites_xray', args),
  retest_favorite: (
    args: Row & {
      request: {
        endpoint: string
        nodes: string
        nodeFingerprint: string
        settings: Settings
      }
    },
  ) => invoke<FavoriteEntry[] | null>('retest_favorite', args),
  approve_probe: (operationId: string) => invoke<void>('approve_probe', { operationId }),
  stop_probe: (operationId: string) => invoke<void>('stop_probe', { operationId }),
}
