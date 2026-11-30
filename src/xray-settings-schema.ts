import { z } from 'zod'

export const defaultXrayUrl = 'https://www.gstatic.com/generate_204'

const numericDraft = z.union([z.number(), z.null(), z.nan()])
const draftSchema = z.object({
  url: z.string(),
  rounds: numericDraft,
  timeout: numericDraft,
  parallel: numericDraft,
})

export type XraySettingsDraft = z.infer<typeof draftSchema>

export const defaultXraySettings = {
  url: defaultXrayUrl,
  rounds: 3,
  timeout: 8,
  parallel: 4,
} satisfies XraySettingsDraft

export const xrayNumberSettings = {
  rounds: { min: 1, max: 10, step: 1 },
  timeout: { min: 1, max: 60, step: 1 },
  parallel: { min: 1, max: 16, step: 1 },
} as const

export type XrayNumberSetting = keyof typeof xrayNumberSettings

function isXrayUrl(value: string) {
  if (!/^https?:\/\/[^/\\?#]/i.test(value) || /[\s\\]/.test(value)) return false
  try {
    const url = new URL(value)
    return Boolean(url.hostname) && !url.username && !url.password
  } catch {
    return false
  }
}

const numericKeys = Object.keys(xrayNumberSettings) as XrayNumberSetting[]

export const xraySettingsSchema = draftSchema.superRefine((values, context) => {
  function issue(key: XrayNumberSetting | 'url', message: string) {
    context.addIssue({ code: 'custom', path: [key], message })
  }

  for (const key of numericKeys) {
    const value = values[key]
    if (value === null) continue
    const { min, max } = xrayNumberSettings[key]
    if (Number.isNaN(value)) issue(key, '请输入有效整数。')
    else if (value < min || value > max || !Number.isInteger(value))
      issue(key, `请输入 ${min}–${max} 之间的整数。`)
  }

  const url = values.url.trim()
  if (url && !isXrayUrl(url)) {
    issue('url', '请输入有效的 HTTP 或 HTTPS 地址，不能包含账号密码或空白字符。')
  }
})

export const storedXraySettingsSchema = draftSchema
  .partial()
  .transform((values) => ({ ...defaultXraySettings, ...values }))
  .pipe(xraySettingsSchema)

export function toSavedXraySettings(values: XraySettingsDraft) {
  if (!xraySettingsSchema.safeParse(values).success) return null
  return JSON.stringify(values)
}

export function toXrayProbeSettings(values: XraySettingsDraft): Record<string, string> {
  const settings: Record<string, string> = {}
  const url = values.url.trim()
  if (url) settings.url = url
  for (const key of numericKeys) {
    const value = values[key]
    if (value !== null && !Number.isNaN(value)) {
      settings[key] = String(value)
    }
  }
  return settings
}
