import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { api } from '@/desktop/api'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export function SaveBeforeClose({
  desktop,
  flush,
}: {
  desktop: boolean
  flush: () => Promise<void>
}) {
  const [state, setState] = useState<{ error: string } | null>(null)
  const [registration, setRegistration] = useState('')
  const [attempt, setAttempt] = useState(0)
  const busy = useRef(false)
  async function close(discard = false) {
    if (busy.current) return
    busy.current = true
    setState({ error: '' })
    let timer: number | undefined
    try {
      if (!discard)
        await Promise.race([
          flush(),
          new Promise<never>((_, reject) => {
            timer = window.setTimeout(
              () => reject(new Error('等待写入超时，请重试或返回编辑。')),
              15_000,
            )
          }),
        ])
      await api.finishClose()
    } catch (err) {
      setState({ error: String(err) })
    } finally {
      window.clearTimeout(timer)
      busy.current = false
    }
  }
  const requested = useEffectEvent(() => {
    if (!state) void close()
  })
  useEffect(() => {
    if (!desktop) return
    let current = true
    void api
      .watchClose(() => {
        if (current) requested()
      })
      .then(
        () => {
          if (current) setRegistration('')
        },
        (err) => {
          if (current) setRegistration(String(err))
        },
      )
    return () => {
      current = false
    }
  }, [desktop, attempt])
  return (
    <Dialog open={Boolean(state || registration)} disablePointerDismissal>
      <DialogContent className="save-before-close-dialog" showCloseButton={false}>
        <DialogHeader className="save-before-close-header">
          <DialogTitle className="save-before-close-title">
            {registration
              ? '无法启用退出保护'
              : state?.error
                ? '保存失败，窗口未关闭'
                : '正在保存并退出'}
          </DialogTitle>
          <DialogDescription className="save-before-close-status">
            {registration || state?.error || '等待本地写入完成…'}
          </DialogDescription>
        </DialogHeader>
        {registration ? (
          <Button className="close-registration-retry" onClick={() => setAttempt((n) => n + 1)}>
            重试
          </Button>
        ) : (
          state?.error && (
            <DialogFooter className="save-before-close-actions">
              <Button variant="outline" onClick={() => setState(null)}>
                返回编辑
              </Button>
              <Button variant="destructive" onClick={() => void close(true)}>
                放弃并退出
              </Button>
              <Button onClick={() => void close()}>重试并退出</Button>
            </DialogFooter>
          )
        )}
      </DialogContent>
    </Dialog>
  )
}
