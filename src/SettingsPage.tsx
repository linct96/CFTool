import { CfstSettings } from '@/CfstSettings'
import { EngineUpdates } from '@/EngineUpdates'
import { GeneralSettings } from '@/GeneralSettings'
import { XraySettings } from '@/XraySettings'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs'
import type { CfstSettingsController } from '@/use-cfst-settings-form'
import type { XraySettingsController } from '@/use-xray-settings-form'

const sections = [
  { id: 'general', label: '常规' },
  { id: 'xray', label: 'Xray 参数' },
  { id: 'cfst', label: 'CFST 参数' },
  { id: 'engines', label: '依赖工具' },
] as const

export type SettingsSection = (typeof sections)[number]['id']

export function SettingsPage({
  active,
  section,
  onSectionChange,
  desktop,
  running,
  setUpdating,
  cfstSettings,
  xraySettings,
  appearance,
}: {
  active: boolean
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  desktop: boolean
  running: boolean
  setUpdating: (updating: boolean) => void
  appearance: Parameters<typeof GeneralSettings>[0]
  cfstSettings: CfstSettingsController
  xraySettings: XraySettingsController
}) {
  const activeSettings =
    section === 'cfst' ? cfstSettings : section === 'xray' ? xraySettings : null

  return (
    <Tabs
      render={<section />}
      id="settings-page"
      aria-labelledby="settings-title"
      hidden={!active}
      className="settings-page h-full overflow-hidden [&[hidden]]:hidden"
      value={section}
      onValueChange={(value) => {
        const next = sections.find(({ id }) => id === value)
        if (next) onSectionChange(next.id)
      }}
    >
      <header className="settings-toolbar flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2.5">
        <div className="settings-toolbar-leading flex items-center gap-3">
          <h1
            id="settings-title"
            className="settings-title text-sm font-semibold tracking-[-0.015em]"
          >
            设置
          </h1>
          <TabsList aria-label="设置分区">
            {sections.map(({ id, label }) => (
              <TabsTab key={id} value={id}>
                {label}
              </TabsTab>
            ))}
          </TabsList>
        </div>
        {activeSettings && (
          <output
            className={`settings-storage-status text-xs ${
              activeSettings.invalidDraft ? 'text-destructive' : 'text-app-muted-foreground'
            }`}
          >
            {activeSettings.status.state === 'loading'
              ? '正在读取…'
              : activeSettings.status.state === 'saving'
                ? '正在保存…'
                : activeSettings.invalidDraft
                  ? '有无效参数，未保存'
                  : null}
          </output>
        )}
      </header>

      <div className="settings-detail-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-background [scrollbar-gutter:stable]">
        <div className="settings-detail-container @container mx-auto flex min-h-full w-full max-w-3xl shrink-0 flex-col px-4 py-5 pb-12 text-xs/relaxed sm:px-6">
          <TabsPanel value="general" className="settings-detail-section">
            {active && <GeneralSettings {...appearance} />}
          </TabsPanel>

          <TabsPanel value="xray" className="settings-detail-section">
            {(xraySettings.status.state === 'load-error' ||
              xraySettings.status.state === 'save-error') && (
              <Alert
                variant="destructive"
                className="xray-storage-error mb-4 flex flex-wrap items-center justify-between gap-2"
              >
                <AlertDescription className="xray-storage-error-message min-w-0 wrap-anywhere">
                  {xraySettings.status.state === 'load-error' ? '读取失败' : '保存失败'}：
                  {xraySettings.status.message}
                </AlertDescription>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={xraySettings.retry}
                  disabled={xraySettings.status.state === 'save-error' && xraySettings.invalidDraft}
                >
                  重试
                </Button>
              </Alert>
            )}
            {active &&
              xraySettings.status.state !== 'loading' &&
              xraySettings.status.state !== 'load-error' && (
                <XraySettings form={xraySettings.form} />
              )}
          </TabsPanel>

          <TabsPanel value="cfst" className="settings-detail-section">
            {(cfstSettings.status.state === 'load-error' ||
              cfstSettings.status.state === 'save-error') && (
              <Alert
                variant="destructive"
                className="cfst-storage-error mb-4 flex flex-wrap items-center justify-between gap-2"
              >
                <AlertDescription className="cfst-storage-error-message min-w-0 wrap-anywhere">
                  {cfstSettings.status.state === 'load-error' ? '读取失败' : '保存失败'}：
                  {cfstSettings.status.message}
                </AlertDescription>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={cfstSettings.retry}
                  disabled={cfstSettings.status.state === 'save-error' && cfstSettings.invalidDraft}
                >
                  重试
                </Button>
              </Alert>
            )}
            {active &&
              cfstSettings.status.state !== 'loading' &&
              cfstSettings.status.state !== 'load-error' && (
                <CfstSettings form={cfstSettings.form} />
              )}
          </TabsPanel>

          <TabsPanel value="engines" keepMounted className="settings-detail-section">
            <EngineUpdates
              active={active && section === 'engines'}
              desktop={desktop}
              running={running}
              setUpdating={setUpdating}
            />
          </TabsPanel>
        </div>
      </div>
    </Tabs>
  )
}
