import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { Check, Monitor, Moon, Sun } from 'lucide-react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { buttonVariants } from '@/components/ui/button'
import { Item, ItemTitle } from '@/components/ui/item'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs'
import {
  applyTheme,
  isThemeChoice,
  loadTheme,
  resolveThemeMode,
  saveTheme,
  systemTheme,
  themeOptions,
} from '@/theme'
import type { ThemePreferences } from '@/theme'

const modes = [
  { value: 'system', icon: Monitor },
  { value: 'light', icon: Sun },
  { value: 'dark', icon: Moon },
] as const
const appearanceTabs = [
  { value: 'light', label: '浅色外观' },
  { value: 'dark', label: '深色外观' },
] as const

type AppearanceMode = (typeof appearanceTabs)[number]['value']

function subscribeToSystemTheme(notify: () => void) {
  systemTheme.addEventListener('change', notify)
  return () => systemTheme.removeEventListener('change', notify)
}

function systemIsDark() {
  return systemTheme.matches
}

function ThemePresets({
  activeMode,
  theme,
  onSelect,
}: {
  activeMode: AppearanceMode
  theme: ThemePreferences
  onSelect: (mode: AppearanceMode, preset: string) => void
}) {
  const [tab, setTab] = useState(activeMode)

  return (
    <Tabs
      className="appearance-preset-tabs gap-3"
      value={tab}
      onValueChange={(value) => {
        if (value === 'light' || value === 'dark') setTab(value)
      }}
    >
      <div className="appearance-preset-toolbar flex flex-wrap items-center justify-between gap-2">
        <TabsList className="appearance-preset-tab-list" aria-label="配色方案">
          {appearanceTabs.map(({ value, label }) => (
            <TabsTab key={value} value={value} className="appearance-preset-tab">
              {activeMode === value && (
                <span
                  className="appearance-mode-current-dot size-1.5 shrink-0 rounded-full bg-status-ok"
                  aria-hidden="true"
                />
              )}
              {label}
              {activeMode === value && (
                <span className="appearance-mode-current-label sr-only">（当前生效）</span>
              )}
            </TabsTab>
          ))}
        </TabsList>
        {tab !== activeMode && (
          <span className="appearance-preset-inactive rounded-md bg-secondary px-2 py-0.5 text-muted-foreground">
            切换至{tab === 'light' ? '浅色' : '深色'}模式后生效
          </span>
        )}
      </div>
      {appearanceTabs.map(({ value, label }) => (
        <TabsPanel key={value} value={value} className="appearance-preset-panel">
          <RadioGroup
            className="appearance-preset-grid grid grid-cols-2 gap-2.5 sm:grid-cols-3"
            aria-label={`${label}配色方案`}
            value={theme[value]}
            onValueChange={(preset) => onSelect(value, preset)}
          >
            {Object.entries(themeOptions[value]).map(([preset, name]) => (
              <Radio.Root
                key={preset}
                value={preset}
                className="appearance-preset-card flex cursor-pointer flex-col gap-2 rounded-lg border border-border bg-background p-2.5 text-left outline-none hover:border-foreground/25 hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring/60 data-checked:border-foreground/35 data-checked:bg-accent/40 data-checked:ring-1 data-checked:ring-foreground/15"
              >
                <span
                  className="appearance-preset-preview flex h-12 overflow-hidden rounded-md border border-border bg-muted"
                  data-theme={value}
                  data-theme-preset={preset}
                  aria-hidden="true"
                >
                  <span className="appearance-preview-rail flex w-3 shrink-0 flex-col items-center gap-1 pt-2">
                    <span className="appearance-preview-rail-dot size-1 rounded-full bg-foreground/35" />
                    <span className="appearance-preview-rail-dot size-1 rounded-full bg-foreground/20" />
                  </span>
                  <span className="appearance-preview-canvas mt-2 flex flex-1 flex-col overflow-hidden rounded-tl-md border-t border-l border-border bg-background">
                    <span className="appearance-preview-toolbar flex h-3.5 items-center border-b border-border bg-sidebar px-1.5">
                      <span className="appearance-preview-primary h-1.5 w-6 rounded-sm bg-primary" />
                    </span>
                    <span className="appearance-preview-content flex flex-1 flex-col justify-center gap-1 px-1.5">
                      <span className="appearance-preview-line h-1 w-3/4 rounded-full bg-foreground/30" />
                      <span className="appearance-preview-line h-1 w-1/2 rounded-full bg-foreground/15" />
                    </span>
                  </span>
                </span>
                <span className="appearance-preset-label flex items-center justify-between gap-1.5 text-xs font-medium">
                  {name}
                  <Radio.Indicator className="appearance-preset-check shrink-0" aria-hidden="true">
                    <Check className="size-3.5" />
                  </Radio.Indicator>
                </span>
              </Radio.Root>
            ))}
          </RadioGroup>
        </TabsPanel>
      ))}
    </Tabs>
  )
}

export function useAppearance() {
  const [theme, setTheme] = useState(loadTheme)
  const [saveFailed, setSaveFailed] = useState(false)
  const systemDark = useSyncExternalStore(subscribeToSystemTheme, systemIsDark)
  const activeMode = resolveThemeMode(theme.mode, systemDark)

  useEffect(() => applyTheme(theme, activeMode), [theme, activeMode])

  function changeTheme(key: keyof ThemePreferences, value: string) {
    if (!isThemeChoice(key, value) || value === theme[key]) return
    const next = { ...theme, [key]: value }
    try {
      saveTheme(next)
      setSaveFailed(false)
      setTheme(next)
    } catch {
      setSaveFailed(true)
    }
  }

  return { theme, activeMode, changeTheme, saveFailed }
}

export function GeneralSettings({
  theme,
  activeMode,
  changeTheme,
  saveFailed,
}: ReturnType<typeof useAppearance>) {
  return (
    <div className="general-theme-settings flex flex-col gap-5">
      <Item
        variant="outline"
        size="sm"
        className="appearance-mode-setting justify-between gap-x-4 gap-y-2"
      >
        <ItemTitle id="appearance-mode-label" className="appearance-mode-label">
          主题模式
        </ItemTitle>
        <RadioGroup
          className="appearance-mode-options inline-flex rounded-md border border-border bg-muted p-0.5"
          aria-labelledby="appearance-mode-label"
          value={theme.mode}
          onValueChange={(value) => changeTheme('mode', value)}
        >
          {modes.map(({ value, icon: Icon }) => (
            <Radio.Root
              key={value}
              value={value}
              className={buttonVariants({
                variant: 'ghost',
                size: 'sm',
                className:
                  'appearance-mode-option cursor-pointer text-muted-foreground data-checked:bg-background data-checked:text-foreground data-checked:shadow-2xs',
              })}
            >
              <Icon className="appearance-mode-icon size-3.5" aria-hidden="true" />
              {themeOptions.mode[value]}
            </Radio.Root>
          ))}
        </RadioGroup>
      </Item>
      <ThemePresets key={activeMode} activeMode={activeMode} theme={theme} onSelect={changeTheme} />
      {saveFailed && (
        <p className="general-theme-error text-xs text-destructive" role="alert">
          主题设置保存失败，请重试。
        </p>
      )}
    </div>
  )
}
