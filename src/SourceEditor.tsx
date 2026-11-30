import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import type { useProbeInput } from '@/use-probe-input'

export function SourceEditor({
  id,
  ariaLabel,
  placeholder,
  storage: { value, edit, commit, blocked, status, retry },
}: {
  id: string
  ariaLabel: string
  placeholder: string
  storage: ReturnType<typeof useProbeInput>
}) {
  const storageError = status.state === 'load-error' || status.state === 'save-error'

  return (
    <Field className="source-editor-field flex min-h-0 min-w-0 flex-1 flex-col gap-1.5">
      <Textarea
        id={id}
        aria-label={ariaLabel}
        className="source-editor-textarea field-sizing-fixed flex-1 overflow-auto py-2 font-mono text-xs/5 md:text-xs/5"
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        disabled={blocked}
        onChange={(event) => edit(event.currentTarget.value)}
        onBlur={commit}
      />
      <div className="source-editor-status flex h-5 shrink-0 items-center justify-between gap-2 text-xs">
        <output
          className={
            storageError
              ? 'source-editor-feedback truncate text-destructive'
              : 'source-editor-feedback truncate text-muted-foreground'
          }
          title={status.message || undefined}
        >
          {status.message}
        </output>
        {storageError && (
          <Button type="button" size="xs" variant="outline" onClick={retry}>
            {status.state === 'load-error' ? '重新读取' : '重试保存'}
          </Button>
        )}
      </div>
    </Field>
  )
}
