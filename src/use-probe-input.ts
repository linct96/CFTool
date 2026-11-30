import { api } from '@/desktop/api'
import { createWriter } from '@/write-queue'
import { useEffect, useRef, useState } from 'react'

const inputs = {
  ips: {
    label: 'IP 列表',
    loadCommand: api.load_ip_list,
    saveCommand: api.save_ip_list,
  },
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

export function useProbeInput(desktop: boolean, input: keyof typeof inputs) {
  const { label, loadCommand, saveCommand } = inputs[input]
  const loading: StorageStatus = { state: 'loading', message: `正在读取本地${label}…` }
  const [value, setValue] = useState('')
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
        draft.current = requested.current = stored ?? ''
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
  }, [desktop, label, loadAttempt, loadCommand, writer])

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

  function edit(change: string | ((current: string) => string)) {
    if (blocked) return
    const next = typeof change === 'string' ? change : change(draft.current)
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
      void persist().catch(() => {})
    }
  }

  const blocked = status.state === 'loading' || status.state === 'load-error'
  return { value, edit, commit, flush, status, retry, blocked }
}
