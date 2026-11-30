export const themeOptions = {
  mode: { system: '自动', light: '浅色', dark: '深色' },
  light: { paper: '素白工作台', slate: '冰岩冷灰', warm: '暖陶米纸' },
  dark: { graphite: '石墨工作台', slate: '冷岩板岩', warm: '暖炭陶灰' },
} as const

export type ThemePreferences = {
  [K in keyof typeof themeOptions]: keyof (typeof themeOptions)[K]
}

const storageKey = 'cftool.theme'
const defaults: ThemePreferences = { mode: 'system', light: 'paper', dark: 'graphite' }
export const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')

export function isThemeChoice<TField extends keyof ThemePreferences>(
  key: TField,
  value: unknown,
): value is ThemePreferences[TField] {
  return typeof value === 'string' && Object.keys(themeOptions[key]).includes(value)
}

export function loadTheme(): ThemePreferences {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (!stored || typeof stored !== 'object') return defaults
    const { mode, light, dark } = stored as Partial<Record<keyof ThemePreferences, unknown>>
    return {
      mode: isThemeChoice('mode', mode) ? mode : defaults.mode,
      light: isThemeChoice('light', light) ? light : defaults.light,
      dark: isThemeChoice('dark', dark) ? dark : defaults.dark,
    }
  } catch {
    return defaults
  }
}

export function saveTheme(preferences: ThemePreferences) {
  localStorage.setItem(storageKey, JSON.stringify(preferences))
}

export function resolveThemeMode(mode: ThemePreferences['mode'], systemDark: boolean) {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode
}

export function applyTheme(
  preferences: ThemePreferences,
  mode = resolveThemeMode(preferences.mode, systemTheme.matches),
) {
  const root = document.documentElement
  root.dataset.theme = mode
  root.dataset.themePreset = preferences[mode]
}
