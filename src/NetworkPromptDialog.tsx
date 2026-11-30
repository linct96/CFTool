import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ToastViewport } from '@/components/ui/toast'

export function NetworkPromptDialog({
  open,
  message,
  rowLabel,
  cancelling,
  confirming,
  stopLabel,
  onStop,
  onContinue,
}: {
  open: boolean
  message?: string
  rowLabel?: string
  cancelling: boolean
  confirming: boolean
  stopLabel: string
  onStop: () => void
  onContinue: () => void
}) {
  return (
    <Dialog
      open={open}
      disablePointerDismissal
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !cancelling && !confirming) onStop()
      }}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>测速前网络提示</DialogTitle>
          {rowLabel && (
            <p className="probe-network-target font-mono text-[0.6875rem] text-muted-foreground">
              {rowLabel}
            </p>
          )}
          <DialogDescription>{message?.replace(/^测速前提示：/, '')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={cancelling || confirming} onClick={onStop}>
            {stopLabel}
          </Button>
          <Button disabled={cancelling || confirming} onClick={onContinue}>
            继续测速
          </Button>
        </DialogFooter>
        {open && <ToastViewport className="absolute top-full right-0 mt-2" />}
      </DialogContent>
    </Dialog>
  )
}
