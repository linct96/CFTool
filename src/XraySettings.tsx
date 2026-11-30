import type { ReactNode } from 'react'
import { defaultXrayUrl, xrayNumberSettings } from '@/xray-settings-schema'
import type { XrayNumberSetting } from '@/xray-settings-schema'
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputNumber } from '@/components/ui/input-number'
import type { XraySettingsForm } from '@/use-xray-settings-form'

const settingField = 'xray-setting-field min-w-0 gap-1.5'
const settingsCard = 'xray-settings-card rounded-lg border border-border bg-card p-4'
const settingsGrid = 'xray-settings-group grid min-w-0 gap-3 @min-[24rem]:grid-cols-3'

function SettingField({
  label,
  name,
  meta,
  children,
}: {
  label: string
  name: string
  meta: { isTouched: boolean; isValid: boolean; errors: ({ message: string } | undefined)[] }
  children: (inputProps: {
    id: string
    'aria-invalid': boolean
    'aria-describedby'?: string
  }) => ReactNode
}) {
  const id = `xray-${name}`
  const invalid = meta.isTouched && !meta.isValid
  const errorId = `${id}-error`

  return (
    <Field className={settingField} data-invalid={invalid}>
      <FieldLabel htmlFor={id} className="xray-setting-label min-w-0">
        {label}
      </FieldLabel>
      {children({ id, 'aria-invalid': invalid, 'aria-describedby': invalid ? errorId : undefined })}
      {invalid && <FieldError id={errorId} errors={meta.errors} />}
    </Field>
  )
}

export function XraySettings({ form }: { form: XraySettingsForm }) {
  function numberField(name: XrayNumberSetting, label: string, placeholder: string) {
    return (
      <form.Field name={name}>
        {(field) => (
          <SettingField label={label} name={name} meta={field.state.meta}>
            {({ id, ...aria }) => (
              <InputNumber
                id={id}
                {...xrayNumberSettings[name]}
                value={Number.isNaN(field.state.value) ? null : field.state.value}
                onBlur={field.handleBlur}
                onValueChange={field.handleChange}
                inputProps={{ ...aria, placeholder }}
              />
            )}
          </SettingField>
        )}
      </form.Field>
    )
  }

  return (
    <form
      noValidate
      aria-label="Xray 测速参数"
      className="xray-settings-form"
      onSubmit={(event) => event.preventDefault()}
    >
      <FieldGroup className="xray-settings-groups grid gap-4">
        <div className={settingsCard}>
          <FieldSet className={settingsGrid}>
            <FieldLegend className="xray-settings-group-title col-span-full mb-1 text-xs font-semibold">
              HTTPS 204 探测
            </FieldLegend>
            {numberField('rounds', '每入口探测轮数', '3')}
            {numberField('parallel', '最大并发路数', '4')}
            {numberField('timeout', '单次超时（秒）', '8')}
            <div className="xray-url-field col-span-full">
              <form.Field name="url">
                {(field) => (
                  <SettingField label="测速 URL" name="url" meta={field.state.meta}>
                    {(inputProps) => (
                      <Input
                        {...inputProps}
                        type="url"
                        placeholder={defaultXrayUrl}
                        value={field.state.value}
                        onBlur={field.handleBlur}
                        onChange={(event) => field.handleChange(event.currentTarget.value)}
                      />
                    )}
                  </SettingField>
                )}
              </form.Field>
            </div>
          </FieldSet>
        </div>
      </FieldGroup>
    </form>
  )
}
