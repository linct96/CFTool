import { z } from 'zod'
import type { CfstCandidateInput } from './desktop/contract'

export const defaultCfstUrl = 'https://cf.xiu2.xyz/url'
export const candidateLimitBounds = { min: 1, max: 1024 } as const
export const fallbackPortBounds = { min: 1, max: 65534 } as const
const fixedPortSchema = z.number().int().min(fallbackPortBounds.min).max(fallbackPortBounds.max)
const candidateLimitSchema = z
  .number()
  .int()
  .min(candidateLimitBounds.min)
  .max(candidateLimitBounds.max)

const numericDraft = z.union([z.number(), z.null(), z.nan()])
const draftSchema = z.object({
  candidateLimit: numericDraft,
  fallbackPort: numericDraft,
  portProtocol: z.enum(['http', 'https']),
  mode: z.enum(['tcp', 'http']),
  download: z.boolean(),
  n: numericDraft,
  t: numericDraft,
  'httping-code': numericDraft,
  cfcolo: z.string(),
  url: z.string(),
  tll: numericDraft,
  tl: numericDraft,
  tlr: numericDraft,
  dn: numericDraft,
  dt: numericDraft,
  sl: numericDraft,
})

export type CfstSettingsDraft = z.infer<typeof draftSchema>

export const defaultCfstSettings = {
  candidateLimit: 256,
  fallbackPort: null,
  portProtocol: 'https',
  mode: 'tcp',
  download: false,
  n: 200,
  t: 4,
  'httping-code': null,
  cfcolo: '',
  url: defaultCfstUrl,
  tll: 0,
  tl: 9999,
  tlr: 0,
  dn: 10,
  dt: 10,
  sl: 0,
} satisfies CfstSettingsDraft

export const numberSettings = {
  n: { min: 1, max: 1000, step: 1 },
  t: { min: 1, max: 100, step: 1 },
  'httping-code': { min: 100, max: 599, step: 1 },
  tll: { min: 0, max: 300000, step: 1 },
  tl: { min: 0, max: 300000, step: 1 },
  tlr: { min: 0, max: 1, step: 'any' },
  dn: { min: 1, max: 1000, step: 1 },
  dt: { min: 1, max: 600, step: 1 },
  sl: { min: 0, max: 100000, step: 'any' },
} as const

export type NumberSetting = keyof typeof numberSettings
type OptionalSetting = NumberSetting | 'url' | 'cfcolo'

export function isCfstSettingEnabled(
  key: OptionalSetting,
  { mode, download }: Pick<CfstSettingsDraft, 'mode' | 'download'>,
) {
  if (key === 'url') return mode === 'http' || download
  if (key === 'httping-code' || key === 'cfcolo') return mode === 'http'
  if (key === 'dn' || key === 'dt' || key === 'sl') return download
  return true
}

function isCfstUrl(value: string) {
  if (!/^https?:\/\/[^/\\?#]/i.test(value) || /[\s\\]/.test(value)) return false
  try {
    const url = new URL(value)
    return Boolean(url.hostname) && !url.username && !url.password
  } catch {
    return false
  }
}

const numericKeys = Object.keys(numberSettings) as NumberSetting[]

export const cfstSettingsSchema = draftSchema.superRefine((values, context) => {
  function issue(key: OptionalSetting | 'candidateLimit' | 'fallbackPort', message: string) {
    context.addIssue({ code: 'custom', path: [key], message })
  }

  const { min: minLimit, max: maxLimit } = candidateLimitBounds
  if (!candidateLimitSchema.safeParse(values.candidateLimit).success)
    issue('candidateLimit', `请输入 ${minLimit}–${maxLimit} 之间的整数。`)
  if (values.fallbackPort !== null && !fixedPortSchema.safeParse(values.fallbackPort).success)
    issue('fallbackPort', `请输入 ${fallbackPortBounds.min}–${fallbackPortBounds.max} 之间的整数。`)

  for (const key of numericKeys) {
    const value = values[key]
    if (value === null || !isCfstSettingEnabled(key, values)) continue
    const { min, max, step } = numberSettings[key]
    if (Number.isNaN(value)) issue(key, '请输入有效数字。')
    else if (value < min || value > max || (step !== 'any' && !Number.isInteger(value)))
      issue(key, `请输入 ${min}–${max} 之间的${step === 'any' ? '数字' : '整数'}。`)
  }

  if ((values.tll ?? defaultCfstSettings.tll) > (values.tl ?? defaultCfstSettings.tl))
    issue('tl', '最高延迟不能低于最低延迟。')

  const colo = values.cfcolo.trim()
  if (
    isCfstSettingEnabled('cfcolo', values) &&
    colo &&
    !/^[A-Za-z]{2,3}(?:,[A-Za-z]{2,3})*$/.test(colo)
  )
    issue('cfcolo', '请输入逗号分隔的地区代码，例如 HKG,NRT。')

  const url = values.url.trim()
  if (isCfstSettingEnabled('url', values) && url && !isCfstUrl(url))
    issue('url', '请输入有效的 HTTP 或 HTTPS 地址，不能包含账号密码或空白字符。')
})

export const storedCfstSettingsSchema = draftSchema
  .extend({ tp: z.unknown() })
  .partial()
  .transform(({ tp, ...values }) => ({
    ...defaultCfstSettings,
    ...values,
    fallbackPort:
      values.fallbackPort === undefined
        ? (fixedPortSchema.safeParse(tp).data ?? null)
        : values.fallbackPort,
  }))
  .pipe(cfstSettingsSchema)

export function toSavedCfstSettings(values: CfstSettingsDraft) {
  if (!cfstSettingsSchema.safeParse(values).success) return null

  // Keep valid inactive settings, but never persist invalid drafts from disabled fields.
  const allFields = cfstSettingsSchema.safeParse({
    ...values,
    mode: 'http',
    download: true,
  })
  if (allFields.success) return JSON.stringify(values)
  const invalidFields = new Set(allFields.error.issues.map(({ path }) => path[0]))
  return JSON.stringify(values, (key, value: unknown) =>
    invalidFields.has(key) ? undefined : value,
  )
}

export function toProbeSettings(values: CfstSettingsDraft) {
  const settings: Record<string, string> = {
    mode: values.mode,
    download: values.download ? 'yes' : 'no',
  }
  for (const key of [...numericKeys, 'cfcolo', 'url'] as const) {
    if (!isCfstSettingEnabled(key, values)) continue
    const value = values[key]
    if (value !== null && String(value).trim() !== '') settings[key] = String(value).trim()
  }
  return settings
}

export function toCfstCandidateInput(
  ips: string,
  {
    candidateLimit,
    fallbackPort,
    portProtocol,
  }: Pick<CfstSettingsDraft, 'candidateLimit' | 'fallbackPort' | 'portProtocol'>,
): CfstCandidateInput | null {
  const limit = candidateLimitSchema.safeParse(candidateLimit)
  if (!limit.success || (fallbackPort !== null && !fixedPortSchema.safeParse(fallbackPort).success))
    return null
  return { ips, candidateLimit: limit.data, ports: { fixed: fallbackPort, protocol: portProtocol } }
}

export function sameCfstCandidateInput(first: CfstCandidateInput, second: CfstCandidateInput) {
  return (
    first.ips === second.ips &&
    first.candidateLimit === second.candidateLimit &&
    first.ports.fixed === second.ports.fixed &&
    (first.ports.fixed !== null || first.ports.protocol === second.ports.protocol)
  )
}
