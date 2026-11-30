import { useStore } from '@tanstack/react-form'
import { ChevronDown, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { isCfstSettingEnabled } from '@/cfst-settings-schema'
import type { CfstSettingsDraft } from '@/cfst-settings-schema'
import type { CfstSettingsForm } from '@/use-cfst-settings-form'

export const quickProbeModes = [
  { label: 'TCPing', value: 'tcp' },
  { label: 'HTTPing', value: 'http' },
] as const

export function formatCfstSummary(values: CfstSettingsDraft) {
  const mode = values.mode === 'http' ? 'HTTPing' : 'TCPing'
  const download = values.download ? '下载测速' : null
  const threads = values.n != null && !Number.isNaN(values.n) ? `最多 ${values.n} 线程` : null
  const colo = values.mode === 'http' && values.cfcolo.trim() ? values.cfcolo.trim() : null
  const port = values.fallbackPort
    ? `补端口 ${values.fallbackPort}`
    : `随机 ${values.portProtocol.toUpperCase()} 端口`
  return [mode, download, port, threads, colo].filter(Boolean).join(' · ')
}

export function QuickConfigPopover({
  form,
  open,
  onOpenChange,
  disabled,
  invalidDraft,
  activeSummary,
  loadError,
  onOpenSettings,
}: {
  form: CfstSettingsForm
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled: boolean
  invalidDraft: boolean
  activeSummary: string
  loadError: boolean
  onOpenSettings: () => void
}) {
  const mode = useStore(form.store, (state) => state.values.mode)
  const download = useStore(form.store, (state) => state.values.download)
  const coloDisabled = !isCfstSettingEnabled('cfcolo', { mode, download })

  const triggerClassName = `probe-config-pill inline-flex h-6 max-w-full items-center gap-1.5 rounded-sm border px-2 font-mono text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-50 ${
    invalidDraft || loadError
      ? 'border-destructive/40 bg-destructive/10 text-destructive'
      : 'border-border bg-muted text-text-normal hover:bg-muted-hover hover:text-foreground'
  }`

  if (loadError) {
    return (
      <button type="button" className={triggerClassName} onClick={onOpenSettings}>
        <SlidersHorizontal className="size-3 shrink-0" aria-hidden="true" />
        <span className="truncate">参数读取失败</span>
      </button>
    )
  }

  return (
    <Popover open={open && !disabled} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={invalidDraft ? '参数无效，点击修改' : `快捷测速参数：${activeSummary}`}
            className={triggerClassName}
          />
        }
      >
        <SlidersHorizontal className="size-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{invalidDraft ? '参数无效' : activeSummary}</span>
        <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent className="probe-quick-config flex w-72 flex-col gap-3">
        <form.Field name="mode">
          {(field) => (
            <Field className="probe-quick-mode min-w-0 gap-1">
              <FieldLabel htmlFor="quick-cfst-mode" className="text-[0.6875rem]">
                测速模式
              </FieldLabel>
              <Select
                items={quickProbeModes}
                value={field.state.value}
                onValueChange={(value) => {
                  if (value) field.handleChange(value)
                }}
              >
                <SelectTrigger id="quick-cfst-mode" size="sm" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {quickProbeModes.map(({ label, value }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          )}
        </form.Field>

        <form.Field name="cfcolo">
          {(field) => {
            const invalid = !coloDisabled && field.state.meta.isTouched && !field.state.meta.isValid
            return (
              <Field
                className="probe-quick-colo min-w-0 gap-1"
                data-disabled={coloDisabled}
                data-invalid={invalid}
              >
                <FieldLabel htmlFor="quick-cfst-cfcolo" className="text-[0.6875rem]">
                  地区过滤
                </FieldLabel>
                <Input
                  id="quick-cfst-cfcolo"
                  className="font-mono"
                  placeholder="例如 HKG,NRT"
                  disabled={coloDisabled}
                  value={field.state.value}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? 'quick-cfst-cfcolo-error' : undefined}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.currentTarget.value)}
                />
                {invalid && (
                  <FieldError id="quick-cfst-cfcolo-error" errors={field.state.meta.errors} />
                )}
              </Field>
            )
          }}
        </form.Field>

        <div className="probe-quick-config-footer flex items-center justify-between gap-2 border-t border-border pt-2.5">
          <form.Field name="download">
            {(field) => (
              <div className="probe-quick-download flex items-center gap-2">
                <Switch
                  id="quick-cfst-download"
                  checked={field.state.value}
                  onCheckedChange={field.handleChange}
                />
                <Label htmlFor="quick-cfst-download" className="text-xs">
                  下载测速
                </Label>
              </div>
            )}
          </form.Field>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="probe-quick-all-settings"
            onClick={() => {
              onOpenChange(false)
              onOpenSettings()
            }}
          >
            全部参数
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
