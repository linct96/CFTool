import { ChevronDown, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputNumber } from '@/components/ui/input-number'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { defaultXraySettings, defaultXrayUrl, xrayNumberSettings } from '@/xray-settings-schema'
import type { XraySettingsDraft } from '@/xray-settings-schema'
import type { XraySettingsForm } from '@/use-xray-settings-form'

export function formatXraySummary(values: XraySettingsDraft) {
  const rounds =
    values.rounds != null && !Number.isNaN(values.rounds)
      ? values.rounds
      : defaultXraySettings.rounds
  const parallel =
    values.parallel != null && !Number.isNaN(values.parallel)
      ? values.parallel
      : defaultXraySettings.parallel
  const timeout =
    values.timeout != null && !Number.isNaN(values.timeout)
      ? values.timeout
      : defaultXraySettings.timeout
  return `${rounds} 轮 · ${parallel} 路 · ${timeout}s`
}

export function XrayQuickConfigPopover({
  form,
  open,
  onOpenChange,
  disabled,
  invalidDraft,
  activeSummary,
  loadError,
  onOpenSettings,
}: {
  form: XraySettingsForm
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled: boolean
  invalidDraft: boolean
  activeSummary: string
  loadError: boolean
  onOpenSettings: () => void
}) {
  const triggerClassName = `xray-config-pill inline-flex h-6 max-w-full items-center gap-1.5 rounded-sm border px-2 font-mono text-[0.6875rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-50 ${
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
            aria-label={
              invalidDraft ? 'Xray 参数无效，点击修改' : `快捷 Xray 参数：${activeSummary}`
            }
            className={triggerClassName}
          />
        }
      >
        <SlidersHorizontal className="size-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{invalidDraft ? '参数无效' : activeSummary}</span>
        <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent className="xray-quick-config flex w-72 flex-col gap-3">
        <div className="xray-quick-config-grid grid grid-cols-3 gap-2">
          <form.Field name="rounds">
            {(field) => {
              const invalid = field.state.meta.isTouched && !field.state.meta.isValid
              return (
                <Field className="xray-quick-rounds min-w-0 gap-1" data-invalid={invalid}>
                  <FieldLabel htmlFor="quick-xray-rounds" className="text-[0.6875rem]">
                    探测轮数
                  </FieldLabel>
                  <InputNumber
                    id="quick-xray-rounds"
                    {...xrayNumberSettings.rounds}
                    value={Number.isNaN(field.state.value) ? null : field.state.value}
                    onBlur={field.handleBlur}
                    onValueChange={field.handleChange}
                    inputProps={{
                      placeholder: '3',
                      'aria-invalid': invalid,
                      'aria-describedby': invalid ? 'quick-xray-rounds-error' : undefined,
                    }}
                  />
                  {invalid && (
                    <FieldError id="quick-xray-rounds-error" errors={field.state.meta.errors} />
                  )}
                </Field>
              )
            }}
          </form.Field>

          <form.Field name="parallel">
            {(field) => {
              const invalid = field.state.meta.isTouched && !field.state.meta.isValid
              return (
                <Field className="xray-quick-parallel min-w-0 gap-1" data-invalid={invalid}>
                  <FieldLabel htmlFor="quick-xray-parallel" className="text-[0.6875rem]">
                    并发路数
                  </FieldLabel>
                  <InputNumber
                    id="quick-xray-parallel"
                    {...xrayNumberSettings.parallel}
                    value={Number.isNaN(field.state.value) ? null : field.state.value}
                    onBlur={field.handleBlur}
                    onValueChange={field.handleChange}
                    inputProps={{
                      placeholder: '4',
                      'aria-invalid': invalid,
                      'aria-describedby': invalid ? 'quick-xray-parallel-error' : undefined,
                    }}
                  />
                  {invalid && (
                    <FieldError id="quick-xray-parallel-error" errors={field.state.meta.errors} />
                  )}
                </Field>
              )
            }}
          </form.Field>

          <form.Field name="timeout">
            {(field) => {
              const invalid = field.state.meta.isTouched && !field.state.meta.isValid
              return (
                <Field className="xray-quick-timeout min-w-0 gap-1" data-invalid={invalid}>
                  <FieldLabel htmlFor="quick-xray-timeout" className="text-[0.6875rem]">
                    超时（秒）
                  </FieldLabel>
                  <InputNumber
                    id="quick-xray-timeout"
                    {...xrayNumberSettings.timeout}
                    value={Number.isNaN(field.state.value) ? null : field.state.value}
                    onBlur={field.handleBlur}
                    onValueChange={field.handleChange}
                    inputProps={{
                      placeholder: '8',
                      'aria-invalid': invalid,
                      'aria-describedby': invalid ? 'quick-xray-timeout-error' : undefined,
                    }}
                  />
                  {invalid && (
                    <FieldError id="quick-xray-timeout-error" errors={field.state.meta.errors} />
                  )}
                </Field>
              )
            }}
          </form.Field>
        </div>

        <form.Field name="url">
          {(field) => {
            const invalid = field.state.meta.isTouched && !field.state.meta.isValid
            return (
              <Field className="xray-quick-url min-w-0 gap-1" data-invalid={invalid}>
                <FieldLabel htmlFor="quick-xray-url" className="text-[0.6875rem]">
                  测速 URL
                </FieldLabel>
                <Input
                  id="quick-xray-url"
                  type="url"
                  className="font-mono text-xs"
                  placeholder={defaultXrayUrl}
                  value={field.state.value}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? 'quick-xray-url-error' : undefined}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.currentTarget.value)}
                />
                {invalid && (
                  <FieldError id="quick-xray-url-error" errors={field.state.meta.errors} />
                )}
              </Field>
            )
          }}
        </form.Field>

        <div className="xray-quick-config-footer flex items-center justify-end border-t border-border pt-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="xray-quick-all-settings"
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
