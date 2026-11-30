import { api } from '@/desktop/api'
import type { CfstInputGroup, CfstInputGroups } from '@/desktop/contract'
import { createWriter } from '@/write-queue'
import { useEffect, useRef, useState } from 'react'

const inputs = {
  nodes: {
    label: 'VLESS 节点',
    loadCommand: api.load_vless_nodes,
    saveCommand: api.save_vless_nodes,
  },
  targets: {
    label: '待测目标',
    loadCommand: api.load_xray_targets,
    saveCommand: api.save_xray_targets,
  },
}

type StorageStatus = {
  state: 'loading' | 'ready' | 'load-error' | 'save-error'
  message: string
}

function useStoredDraft<T>(
  desktop: boolean,
  initialValue: T,
  {
    label,
    loadCommand,
    saveCommand,
  }: {
    label: string
    loadCommand: () => Promise<T | null>
    saveCommand: (value: T) => Promise<void>
  },
) {
  const loading: StorageStatus = { state: 'loading', message: `正在读取本地${label}…` }
  const [value, setValue] = useState(initialValue)
  const draft = useRef(value)
  const requested = useRef(value)
  const [writer] = useState(() => createWriter(saveCommand))
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [status, setStatus] = useState<StorageStatus>(
    desktop ? loading : { state: 'ready', message: '' },
  )

  useEffect(() => {
    if (!desktop) return
    let cancelled = false
    void loadCommand().then(
      (stored) => {
        if (cancelled) return
        draft.current = requested.current = stored ?? initialValue
        writer.seed(draft.current)
        setValue(draft.current)
        setStatus({ state: 'ready', message: stored === null ? '' : `已载入本地${label}。` })
      },
      (err: unknown) => {
        if (!cancelled) setStatus({ state: 'load-error', message: `读取失败：${String(err)}` })
      },
    )
    return () => {
      cancelled = true
    }
  }, [desktop, initialValue, label, loadAttempt, loadCommand, writer])

  async function persist() {
    if (!desktop) return
    const snapshot = requested.current
    setStatus({ state: 'ready', message: '正在保存' + label + '…' })
    try {
      await writer.save(snapshot)
      if (snapshot === requested.current)
        setStatus({
          state: 'ready',
          message: snapshot === draft.current ? label + '已保存到本地。' : '',
        })
    } catch (err) {
      if (snapshot === requested.current)
        setStatus({ state: 'save-error', message: '保存失败：' + String(err) })
      throw err
    }
  }
  function flush() {
    if (!desktop || blocked) return Promise.resolve()
    if (draft.current === requested.current) return writer.flush()
    requested.current = draft.current
    return persist()
  }

  function edit(change: (current: T) => T) {
    if (blocked) return
    const next = change(draft.current)
    if (next === draft.current) return
    draft.current = next
    setValue(next)
    setStatus((current) =>
      current.state === 'ready' && current.message ? { state: 'ready', message: '' } : current,
    )
  }

  function commit() {
    if (blocked || draft.current === requested.current) return
    requested.current = draft.current
    void persist().catch(() => {})
  }

  function retry() {
    if (status.state === 'load-error') {
      setStatus(loading)
      setLoadAttempt((attempt) => attempt + 1)
    } else if (status.state === 'save-error') {
      requested.current = draft.current
      void persist().catch(() => {})
    }
  }

  const blocked = status.state === 'loading' || status.state === 'load-error'
  return { value, edit, commit, flush, status, retry, blocked }
}

export function useProbeInput(desktop: boolean, input: keyof typeof inputs) {
  const storage = useStoredDraft(desktop, '', inputs[input])
  return {
    ...storage,
    edit: (change: string | ((current: string) => string)) =>
      storage.edit(typeof change === 'string' ? () => change : change),
  }
}

const defaultGroup: CfstInputGroup = { id: 'default', name: '默认组', ips: '' }
const initialGroups: CfstInputGroups = { activeId: defaultGroup.id, groups: [defaultGroup] }

export type InputGroupAction = 'create' | 'copy' | 'rename'

export function useCfstInputGroups(desktop: boolean) {
  const storage = useStoredDraft(desktop, initialGroups, {
    label: '输入组',
    loadCommand: api.load_cfst_input_groups,
    saveCommand: api.save_cfst_input_groups,
  })
  const { activeId, groups } = storage.value
  const active = groups.find((group) => group.id === activeId) ?? defaultGroup

  function select(id: string) {
    storage.edit((current) =>
      id === current.activeId || !current.groups.some((group) => group.id === id)
        ? current
        : { ...current, activeId: id },
    )
    storage.commit()
  }

  function edit(change: string | ((current: string) => string), id = activeId) {
    storage.edit((current) => {
      const group = current.groups.find((item) => item.id === id)
      if (!group) return current
      const ips = typeof change === 'string' ? change : change(group.ips)
      if (ips === group.ips) return current
      return {
        ...current,
        groups: current.groups.map((item) => (item.id === id ? { ...item, ips } : item)),
      }
    })
  }

  function saveGroup(action: InputGroupAction, name: string) {
    storage.edit((current) => {
      const source = current.groups.find((group) => group.id === current.activeId)
      if (!source) return current
      if (action === 'rename') {
        if (name === source.name) return current
        return {
          ...current,
          groups: current.groups.map((group) =>
            group.id === source.id ? { ...group, name } : group,
          ),
        }
      }
      const id = crypto.getRandomValues(new Uint32Array(4)).join('-')
      const newGroup = { id, name, ips: action === 'copy' ? source.ips : '' }
      return { activeId: id, groups: [...current.groups, newGroup] }
    })
    storage.commit()
  }

  return { ...storage, value: active.ips, active, groups, select, edit, saveGroup }
}
