import { useState } from 'react'
import { api, taskChannel } from '@/desktop/api'
import type { ProbeEvent, RowEvent } from '@/desktop/contract'
import { createOperationController } from '@/operation'
import type { Operation } from '@/operation'

export function useOperation() {
  const [operations, setOperations] = useState<Operation[]>([])
  const [controller] = useState(() => createOperationController(setOperations, api))
  function channel<TEvent extends ProbeEvent | RowEvent>(
    id: string,
    receive: (event: TEvent) => void,
  ) {
    return taskChannel<TEvent>((event) => {
      if (!controller.owns(id)) return
      if (event.kind === 'accepted') {
        controller.accept(id)
        return
      }
      if (event.kind === 'routeWarning') controller.warn(id, event.message)
      receive(event)
    })
  }
  return { active: operations.length ? operations[0] : null, operations, controller, channel }
}
export type OperationSession = ReturnType<typeof useOperation>
