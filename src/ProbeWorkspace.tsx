import { Toast } from '@base-ui/react/toast'
import { useStore } from '@tanstack/react-form'
import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useCfstView } from '@/CfstPage'
import { useFavoritesView } from '@/FavoritesPage'
import { QuickConfigPopover, formatCfstSummary } from '@/QuickConfigPopover'
import type { SettingsSection } from '@/SettingsPage'
import { XrayQuickConfigPopover, formatXraySummary } from '@/XrayQuickConfigPopover'
import { useXrayView } from '@/XrayPage'
import type { HandoffRunRequest } from '@/XrayPage'
import { ToastViewport } from '@/components/ui/toast'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs'
import type { CfstSettingsController } from '@/use-cfst-settings-form'
import type { FavoritesController } from '@/use-favorites'
import type { OperationSession } from '@/use-operation'
import type { useCfstInputGroups, useProbeInput } from '@/use-probe-input'
import type { XraySettingsController } from '@/use-xray-settings-form'
import { appendXrayTargets } from '@/xray-targets'

export type ProbeTab = 'cfst' | 'xray' | 'favorites'

function Workspace({
  active,
  desktop,
  session,
  updating,
  cfstSettings,
  xraySettings,
  ipStorage,
  targetStorage,
  nodeStorage,
  favorites,
  onOpenSettings,
}: {
  active: boolean
  desktop: boolean
  session: OperationSession
  updating: boolean
  cfstSettings: CfstSettingsController
  xraySettings: XraySettingsController
  ipStorage: ReturnType<typeof useCfstInputGroups>
  targetStorage: ReturnType<typeof useProbeInput>
  nodeStorage: ReturnType<typeof useProbeInput>
  favorites: FavoritesController
  onOpenSettings: (section: SettingsSection) => void
}) {
  const { add } = Toast.useToastManager()
  const activeOperation = session.active
  const [tab, setTab] = useState<ProbeTab>('cfst')
  const [quickConfigOpen, setQuickConfigOpen] = useState(false)
  const [handoffRun, setHandoffRun] = useState<HandoffRunRequest | null>(null)
  const handoffSeq = useRef(0)

  const cfstSummary = useStore(cfstSettings.form.store, ({ values }) => formatCfstSummary(values))
  const xraySummary = useStore(xraySettings.form.store, ({ values }) => formatXraySummary(values))

  const cfstRunning = activeOperation?.owner === 'cfst' && !activeOperation.row
  const xrayRunning = activeOperation?.owner === 'xray' && !activeOperation.row
  const favoritesRunning = activeOperation?.owner === 'favorites' && !activeOperation.row
  const cfstBusy = activeOperation?.owner === 'cfst'
  const xrayBusy = activeOperation?.owner === 'xray'
  const favoritesBusy = activeOperation?.owner === 'favorites'
  const otherBusyForCfst = activeOperation !== null && activeOperation.owner !== 'cfst'
  const otherBusyForXray = activeOperation !== null && activeOperation.owner !== 'xray'
  const otherBusyForFavorites = activeOperation !== null && activeOperation.owner !== 'favorites'

  const quickConfigDisabled =
    tab === 'cfst'
      ? cfstRunning || otherBusyForCfst || cfstSettings.status.state === 'loading'
      : tab === 'xray'
        ? xrayRunning || otherBusyForXray || xraySettings.status.state === 'loading'
        : activeOperation !== null || xraySettings.status.state === 'loading'

  const closeQuickConfig = useCallback(() => {
    setQuickConfigOpen(false)
  }, [])

  const clearHandoff = useCallback(() => {
    setHandoffRun(null)
  }, [])

  function handleSendToXray(entries: string[], autoStart: boolean) {
    if (targetStorage.blocked || entries.length === 0) return
    const { value: nextTargets, added } = appendXrayTargets(targetStorage.value, entries)
    if (added > 0) {
      targetStorage.edit(nextTargets)
      targetStorage.commit()
    }
    setQuickConfigOpen(false)
    setTab('xray')
    if (autoStart) {
      handoffSeq.current += 1
      setHandoffRun({ id: handoffSeq.current, targetsText: entries.join('\n') })
    } else {
      add({
        title: added > 0 ? `已加入 ${added} 个待测目标` : '目标已存在 Xray 列表中',
        type: added > 0 ? 'success' : undefined,
      })
    }
  }

  const cfst = useCfstView({
    desktop,
    visible: active && tab === 'cfst',
    running: cfstRunning,
    otherBusy: otherBusyForCfst,
    updating,
    session,
    cfstSettings,
    ipStorage,
    onCloseQuickConfig: closeQuickConfig,
    onOpenSettings: () => onOpenSettings('cfst'),
    xrayTargetsBlocked: targetStorage.blocked,
    onSendToXray: handleSendToXray,
  })

  const xray = useXrayView({
    desktop,
    visible: active && tab === 'xray',
    running: xrayRunning,
    otherBusy: otherBusyForXray,
    updating,
    session,
    xraySettings,
    targetStorage,
    nodeStorage,
    favorites,
    handoffRun,
    onHandoffHandled: clearHandoff,
    onCloseQuickConfig: closeQuickConfig,
    onOpenSettings: () => onOpenSettings('xray'),
  })

  const saved = useFavoritesView({
    desktop,
    visible: active && tab === 'favorites',
    running: favoritesRunning,
    otherBusy: otherBusyForFavorites,
    updating,
    session,
    xraySettings,
    nodeStorage,
    favorites,
    onCloseQuickConfig: closeQuickConfig,
    onOpenSettings: () => onOpenSettings('xray'),
    onGoToXray: () => setTab('xray'),
  })

  const view = tab === 'cfst' ? cfst : tab === 'xray' ? xray : saved
  const showCfstQuick = tab === 'cfst' && !cfst.inHistoryReplay
  const showXrayQuick = (tab === 'xray' && !xray.inHistoryReplay) || tab === 'favorites'

  return (
    <Tabs
      render={<section />}
      id="probe-page"
      aria-labelledby="probe-title"
      hidden={!active}
      className="probe-workspace h-full overflow-hidden [&[hidden]]:hidden"
      value={tab}
      onValueChange={(value) => {
        if (value === 'cfst' || value === 'xray' || value === 'favorites') {
          setQuickConfigOpen(false)
          setTab(value)
        }
      }}
    >
      <header className="probe-toolbar flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2.5">
        <div className="probe-toolbar-leading flex min-w-0 flex-wrap items-center gap-2">
          <h1 id="probe-title" className="sr-only">
            IP 优选与 Xray 测速
          </h1>
          <TabsList aria-label="优选视图" className="probe-view-tabs">
            <TabsTab value="cfst" className="probe-view-tab">
              <span>CFST 初筛</span>
              {cfstBusy && tab !== 'cfst' && (
                <span
                  className="probe-tab-running-dot size-1.5 shrink-0 animate-pulse rounded-full bg-dot-status-working"
                  aria-hidden="true"
                />
              )}
            </TabsTab>
            <TabsTab value="xray" className="probe-view-tab">
              <span>Xray 测速</span>
              {xrayBusy && tab !== 'xray' && (
                <span
                  className="probe-tab-running-dot size-1.5 shrink-0 animate-pulse rounded-full bg-dot-status-working"
                  aria-hidden="true"
                />
              )}
            </TabsTab>
            <TabsTab value="favorites" className="probe-view-tab">
              <span>收藏</span>
              {favorites.status.state !== 'loading' && (
                <span className="probe-favorites-count font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                  {favorites.entries.length}
                </span>
              )}
              {favoritesBusy && tab !== 'favorites' && (
                <span
                  className="probe-tab-running-dot size-1.5 shrink-0 animate-pulse rounded-full bg-dot-status-working"
                  aria-hidden="true"
                />
              )}
            </TabsTab>
          </TabsList>
          {showCfstQuick && (
            <QuickConfigPopover
              form={cfstSettings.form}
              open={quickConfigOpen}
              onOpenChange={setQuickConfigOpen}
              disabled={quickConfigDisabled}
              invalidDraft={!cfst.runSummary && cfstSettings.invalidDraft}
              activeSummary={cfst.runSummary ?? cfstSummary}
              loadError={!cfst.runSummary && cfstSettings.status.state === 'load-error'}
              onOpenSettings={() => onOpenSettings('cfst')}
            />
          )}
          {showXrayQuick && (
            <XrayQuickConfigPopover
              form={xraySettings.form}
              open={quickConfigOpen}
              onOpenChange={setQuickConfigOpen}
              disabled={quickConfigDisabled}
              invalidDraft={!view.runSummary && xraySettings.invalidDraft}
              activeSummary={view.runSummary ?? xraySummary}
              loadError={!view.runSummary && xraySettings.status.state === 'load-error'}
              onOpenSettings={() => onOpenSettings('xray')}
            />
          )}
        </div>
        <div className="workspace-toolbar-actions flex shrink-0 flex-wrap items-center gap-2">
          {view.toolbarActions}
        </div>
      </header>

      <TabsPanel
        value="cfst"
        keepMounted
        className="cfst-view-panel flex min-h-0 flex-1 flex-col overflow-hidden [&[hidden]]:hidden"
      >
        {cfst.content}
      </TabsPanel>

      <TabsPanel
        value="xray"
        keepMounted
        className="xray-view-panel flex min-h-0 flex-1 flex-col overflow-hidden [&[hidden]]:hidden"
      >
        {xray.content}
      </TabsPanel>

      <TabsPanel
        value="favorites"
        keepMounted
        className="favorites-view-panel flex min-h-0 flex-1 flex-col overflow-hidden [&[hidden]]:hidden"
      >
        {saved.content}
      </TabsPanel>

      {!cfst.overlay &&
        !xray.overlay &&
        !saved.overlay &&
        createPortal(
          <ToastViewport
            className={view.bulkBarVisible ? 'fixed right-3 bottom-28' : 'fixed right-3 bottom-11'}
          />,
          document.body,
        )}
    </Tabs>
  )
}

export function ProbeWorkspace(props: Parameters<typeof Workspace>[0]) {
  return (
    <Toast.Provider timeout={7000} limit={Infinity}>
      <Workspace {...props} />
    </Toast.Provider>
  )
}
