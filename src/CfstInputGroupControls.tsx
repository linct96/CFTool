import { useForm } from '@tanstack/react-form'
import { useState } from 'react'
import { z } from 'zod'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { InputGroupAction, useCfstInputGroups } from '@/use-probe-input'

const groupActions = { create: '新建', copy: '复制', rename: '重命名' } as const

type InputGroups = ReturnType<typeof useCfstInputGroups>

function InputGroupNameDialog({
  action,
  storage,
  onClose,
  onSaved,
}: {
  action: InputGroupAction
  storage: InputGroups
  onClose: () => void
  onSaved: () => void
}) {
  const { active, groups } = storage
  const nameSchema = z.object({
    name: z
      .string()
      .trim()
      .min(1, '请输入输入组名称')
      .max(80, '名称最多 80 个字符')
      .refine(
        (name) =>
          !groups.some(
            (group) => group.name === name && (action !== 'rename' || group.id !== active.id),
          ),
        '已有同名输入组',
      ),
  })
  const form = useForm({
    defaultValues: {
      name:
        action === 'rename'
          ? active.name
          : action === 'copy'
            ? `${active.name.slice(0, 76)}（副本）`
            : '',
    },
    validators: { onSubmit: nameSchema },
    onSubmit: ({ value }) => {
      storage.saveGroup(action, value.name.trim())
      onSaved()
    },
  })

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="cfst-group-name-dialog" showCloseButton={false}>
        <DialogHeader className="cfst-group-name-header">
          <DialogTitle className="cfst-group-name-title">{groupActions[action]}输入组</DialogTitle>
        </DialogHeader>
        <form
          className="cfst-group-name-form flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void form.handleSubmit()
          }}
        >
          <form.Field name="name">
            {(field) => (
              <Field className="cfst-group-name-field" data-invalid={!field.state.meta.isValid}>
                <FieldLabel className="cfst-group-name-label" htmlFor="cfst-group-name">
                  名称
                </FieldLabel>
                <Input
                  id="cfst-group-name"
                  className="cfst-group-name-input"
                  value={field.state.value}
                  aria-invalid={!field.state.meta.isValid}
                  aria-describedby={!field.state.meta.isValid ? 'cfst-group-name-error' : undefined}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.currentTarget.value)}
                />
                <FieldError
                  className="cfst-group-name-error"
                  id="cfst-group-name-error"
                  errors={field.state.meta.errors}
                />
              </Field>
            )}
          </form.Field>
          <DialogFooter className="cfst-group-name-actions">
            <Button
              className="cfst-group-name-cancel"
              type="button"
              variant="outline"
              onClick={onClose}
            >
              取消
            </Button>
            <form.Subscribe selector={(state) => state.isSubmitting}>
              {(submitting) => (
                <Button className="cfst-group-name-save" type="submit" disabled={submitting}>
                  保存
                </Button>
              )}
            </form.Subscribe>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function CfstInputGroupControls({
  storage,
  disabled,
  onGroupChange,
}: {
  storage: InputGroups
  disabled: boolean
  onGroupChange: () => void
}) {
  const [action, setAction] = useState<InputGroupAction | null>(null)
  const { active, groups, select } = storage

  return (
    <div className="cfst-input-groups flex shrink-0 flex-wrap items-center gap-1.5">
      <Select
        items={groups.map(({ id, name }) => ({ value: id, label: name }))}
        value={active.id}
        disabled={disabled}
        onValueChange={(id) => {
          if (!id || id === active.id) return
          select(id)
          onGroupChange()
        }}
      >
        <SelectTrigger className="cfst-input-group-select min-w-24 flex-1" aria-label="输入组">
          <SelectValue className="cfst-input-group-name min-w-0 truncate" />
        </SelectTrigger>
        <SelectContent className="cfst-input-group-menu" alignItemWithTrigger={false}>
          <SelectGroup className="cfst-input-group-options">
            {groups.map(({ id, name }) => (
              <SelectItem className="cfst-input-group-option wrap-anywhere" key={id} value={id}>
                {name}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <div className="cfst-input-group-actions flex items-center gap-1">
        {Object.entries(groupActions).map(([value, label]) => (
          <Button
            className="cfst-input-group-action"
            key={value}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => setAction(value as InputGroupAction)}
          >
            {label}
          </Button>
        ))}
      </div>
      {action && (
        <InputGroupNameDialog
          action={action}
          storage={storage}
          onClose={() => setAction(null)}
          onSaved={() => {
            setAction(null)
            onGroupChange()
          }}
        />
      )}
    </div>
  )
}
