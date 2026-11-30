import { GaugeIcon } from '@phosphor-icons/react/dist/csr/Gauge'
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix'
import { isTauri } from '@tauri-apps/api/core'
import { useState } from 'react'
import { useAppearance } from '@/GeneralSettings'
import { SaveBeforeClose } from '@/SaveBeforeClose'
import { ProbeWorkspace } from '@/ProbeWorkspace'
import { useOperation } from '@/use-operation'
import { SettingsPage } from '@/SettingsPage'
import type { SettingsSection } from '@/SettingsPage'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useCfstSettingsForm } from '@/use-cfst-settings-form'
import { useFavorites } from '@/use-favorites'
import { useCfstInputGroups, useProbeInput } from '@/use-probe-input'
import { useXraySettingsForm } from '@/use-xray-settings-form'

const primaryNavigation = [{ id: 'probe', label: '优选', icon: GaugeIcon }] as const

const settingsNav = { id: 'settings', label: '设置', icon: GearSixIcon } as const

type PageId = (typeof primaryNavigation)[number]['id'] | (typeof settingsNav)['id']

function App() {
  const [page, setPage] = useState<PageId>('probe')
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general')
  const appearance = useAppearance()
  const session = useOperation()
  const activeOperation = session.active
  const running = activeOperation !== null && !activeOperation.row
  const [updating, setUpdating] = useState(false)
  const desktop = isTauri()
  const platform = import.meta.env.TAURI_ENV_PLATFORM
  const nativeTitlebar = platform === 'linux' || platform === 'windows'
  const cfstSettings = useCfstSettingsForm(desktop)
  const xraySettings = useXraySettingsForm(desktop)
  const nodeStorage = useProbeInput(desktop, 'nodes')
  const ipStorage = useCfstInputGroups(desktop)
  const targetStorage = useProbeInput(desktop, 'targets')
  const favorites = useFavorites(desktop)

  function renderNavItem({
    id,
    label,
    icon: Icon,
  }: {
    id: PageId
    label: string
    icon: typeof GaugeIcon
  }) {
    return (
      <Tooltip key={id}>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="navigation"
              size="icon-xl"
              aria-label={label}
              aria-controls={`${id}-page`}
              aria-current={page === id ? 'page' : undefined}
              onClick={() => setPage(id)}
            />
          }
        >
          <Icon weight={page === id ? 'fill' : 'regular'} aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="right">{label}</TooltipContent>
      </Tooltip>
    )
  }

  return (
    <div className="app-shell flex h-dvh flex-col overflow-hidden bg-muted">
      <SaveBeforeClose
        desktop={desktop}
        flush={async () => {
          const writes = await Promise.allSettled([
            ipStorage.flush(),
            targetStorage.flush(),
            nodeStorage.flush(),
            cfstSettings.flush(),
            xraySettings.flush(),
          ])
          const failed = writes.find((write) => write.status === 'rejected')
          if (failed?.status === 'rejected') throw new Error(String(failed.reason))
        }}
      />
      {(!nativeTitlebar || (running && page !== 'probe')) && (
        <header
          data-tauri-drag-region={nativeTitlebar ? undefined : 'deep'}
          className="app-titlebar flex h-11 shrink-0 items-center justify-end px-3 text-xs select-none"
        >
          <output className="app-running-indicator flex items-center gap-1.5 text-app-muted-foreground">
            {running && page !== 'probe' && (
              <>
                <span
                  className="app-running-dot size-1.5 animate-pulse rounded-full bg-dot-status-working"
                  aria-hidden="true"
                />
                测速进行中
              </>
            )}
          </output>
        </header>
      )}
      <div className="app-frame flex min-h-0 flex-1">
        <TooltipProvider>
          <nav
            aria-label="主导航"
            className="app-rail flex w-12 shrink-0 flex-col items-center justify-between pt-2 pb-3"
          >
            <div className="app-rail-primary flex flex-col items-center gap-1">
              {primaryNavigation.map(renderNavItem)}
            </div>
            {renderNavItem(settingsNav)}
          </nav>
        </TooltipProvider>
        <main className="app-workspace min-h-0 min-w-0 flex-1 overflow-hidden rounded-tl-2xl border-t border-l border-border bg-background">
          {/* Keep drafts and in-flight operations mounted when changing pages. */}
          <ProbeWorkspace
            active={page === 'probe'}
            desktop={desktop}
            session={session}
            updating={updating}
            cfstSettings={cfstSettings}
            xraySettings={xraySettings}
            ipStorage={ipStorage}
            targetStorage={targetStorage}
            nodeStorage={nodeStorage}
            favorites={favorites}
            onOpenSettings={(section) => {
              setSettingsSection(section)
              setPage('settings')
            }}
          />
          <SettingsPage
            appearance={appearance}
            active={page === 'settings'}
            section={settingsSection}
            onSectionChange={setSettingsSection}
            desktop={desktop}
            running={activeOperation !== null}
            setUpdating={setUpdating}
            cfstSettings={cfstSettings}
            xraySettings={xraySettings}
          />
        </main>
      </div>
    </div>
  )
}

export default App
