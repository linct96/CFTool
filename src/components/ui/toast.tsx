import { Toast } from '@base-ui/react/toast'
import { cn } from 'cn'
import { Button } from '@/components/ui/button'

export function ToastViewport({ className }: { className?: string }) {
  const { toasts } = Toast.useToastManager()

  return (
    <Toast.Viewport
      aria-label="操作通知"
      className={cn(
        'toast-viewport pointer-events-none z-60 flex max-h-[40dvh] max-w-[calc(100%-2rem)] flex-col gap-2 overflow-y-auto p-1 outline-none',
        toasts.length > 0 && 'pointer-events-auto',
        className,
      )}
    >
      {toasts.map((toast) => (
        <Toast.Root
          key={toast.id}
          toast={toast}
          swipeDirection={[]}
          onKeyDown={(event) => {
            if (toast.actionProps && event.key === 'Escape') event.preventBaseUIHandler()
          }}
          className="toast-notification flex shrink-0 items-center justify-between gap-3 rounded-lg border border-border bg-popover px-3 py-2 text-popover-foreground shadow-md data-ending-style:hidden"
        >
          <Toast.Content className="toast-message min-w-0">
            <Toast.Title className="toast-title font-medium data-[type=error]:text-destructive" />
            <Toast.Description className="toast-description wrap-anywhere text-muted-foreground" />
          </Toast.Content>
          <Toast.Action render={<Button variant="outline" size="xs" />} />
        </Toast.Root>
      ))}
    </Toast.Viewport>
  )
}
