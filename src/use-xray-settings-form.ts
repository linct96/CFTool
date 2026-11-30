import { revalidateLogic, useForm, useStore } from '@tanstack/react-form'
import { createWriter } from '@/write-queue'
import { api } from '@/desktop/api'
import { useEffect, useRef, useState } from 'react'
import {
  defaultXraySettings,
  storedXraySettingsSchema,
  toSavedXraySettings,
  toXrayProbeSettings,
  xraySettingsSchema,
} from './xray-settings-schema'
import type { XraySettingsDraft } from './xray-settings-schema'

type SubmitXrayProbe = {
  start: (settings: Record<string, string>) => Promise<void>
  invalid: () => void
}

type StorageStatus =
  | { state: 'loading' | 'ready' | 'saving' }
  | { state: 'load-error' | 'save-error'; message: string }

export function useXraySettingsForm(desktop: boolean) {
  const defaultValues: XraySettingsDraft = defaultXraySettings
  const form = useForm({
    defaultValues,
    onSubmitMeta: undefined as SubmitXrayProbe | undefined,
    validationLogic: revalidateLogic({ mode: 'change', modeAfterSubmission: 'change' }),
    validators: { onDynamic: xraySettingsSchema },
    onSubmit: ({ value, meta }) => {
      void meta.start(toXrayProbeSettings(value))
    },
    onSubmitInvalid: ({ meta }) => meta.invalid(),
  })
  const [status, setStatus] = useState<StorageStatus>({ state: desktop ? 'loading' : 'ready' })
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [writer] = useState(() => createWriter((settings) => api.save_xray_settings({ settings })))
  const saved = useRef<string | null>(null)
  const snapshot = useStore(form.store, (state) =>
    desktop ? toSavedXraySettings(state.values) : null,
  )

  useEffect(() => {
    if (!desktop) return
    let cancelled = false
    void api
      .load_xray_settings()
      .then((stored) => {
        if (cancelled) return
        const parsed = storedXraySettingsSchema.safeParse(stored ?? {})
        if (!parsed.success) throw new Error('config.json 中的 Xray 参数无效')
        saved.current = toSavedXraySettings(parsed.data)
        if (saved.current !== null) writer.seed(saved.current)
        form.reset(parsed.data, { keepDefaultValues: true })
        setStatus({ state: 'ready' })
      })
      .catch((err: unknown) => {
        if (!cancelled) setStatus({ state: 'load-error', message: String(err) })
      })
    return () => {
      cancelled = true
    }
  }, [desktop, form, loadAttempt, writer])

  useEffect(() => {
    if (status.state !== 'ready' || snapshot === null || snapshot === saved.current) return
    setStatus({ state: 'saving' })
    void writer.save(snapshot).then(
      () => {
        saved.current = snapshot
        setStatus({ state: 'ready' })
      },
      (err: unknown) => setStatus({ state: 'save-error', message: String(err) }),
    )
  }, [snapshot, status.state, writer])

  function retry() {
    if (status.state === 'load-error') {
      setStatus({ state: 'loading' })
      setLoadAttempt((attempt) => attempt + 1)
    } else if (status.state === 'save-error' && snapshot !== null) {
      setStatus({ state: 'ready' })
    }
  }

  async function flush() {
    if (!desktop || status.state === 'loading' || status.state === 'load-error') return
    const value = toSavedXraySettings(form.state.values)
    if (value === null) await writer.flush()
    else await writer.save(value)
  }

  return { form, status, retry, flush, invalidDraft: desktop && snapshot === null }
}

export type XraySettingsController = ReturnType<typeof useXraySettingsForm>
export type XraySettingsForm = XraySettingsController['form']
