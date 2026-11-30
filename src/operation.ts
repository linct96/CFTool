import type { RowProbe } from './result-model'

export type Owner = 'cfst' | 'xray' | 'favorites'
export type Operation = {
  id: string
  owner: Owner
  row: { target: RowProbe; historyId: string | null } | null
  rowProgress: string
  accepted: boolean
  stopping: boolean
  confirming: boolean
  warning: { message: string } | null
}

type ActiveOperation = Operation & { onError: (cause: unknown) => void }

export function createOperationController(
  publish: (operations: Operation[]) => void,
  control: {
    approve_probe: (id: string) => Promise<void>
    stop_probe: (id: string) => Promise<void>
  },
) {
  const tasks = new Map<string, ActiveOperation>()
  function update(task: ActiveOperation) {
    tasks.set(task.id, task)
    publish([...tasks.values()])
  }

  function ownedTask(owner: Owner, id?: string) {
    const task = id === undefined ? tasks.values().next().value : tasks.get(id)
    return task?.owner === owner ? task : undefined
  }

  async function sendStop(id: string) {
    try {
      await control.stop_probe(id)
    } catch (err) {
      const task = tasks.get(id)
      if (task) {
        update({ ...task, stopping: false })
        task.onError(err)
      }
    }
  }
  return {
    busy: () => tasks.size > 0,
    owns: (id: string) => tasks.has(id),
    begin(owner: Owner, row: Operation['row'], onError: (cause: unknown) => void, limit = 1) {
      if (tasks.size) {
        if (owner !== 'xray' || !row || tasks.size >= limit) return null
        for (const task of tasks.values()) {
          if (
            task.owner !== 'xray' ||
            !task.row ||
            (task.row.historyId === row.historyId &&
              task.row.target.node === row.target.node &&
              task.row.target.endpoint === row.target.endpoint)
          )
            return null
        }
      }
      const id = crypto.getRandomValues(new Uint32Array(4)).join('-')
      update({
        id,
        owner,
        row,
        rowProgress: '',
        accepted: false,
        stopping: false,
        confirming: false,
        warning: null,
        onError,
      })
      return id
    },
    accept(id: string) {
      const task = tasks.get(id)
      if (!task || task.accepted) return
      update({ ...task, accepted: true })
      if (task.stopping) void sendStop(id)
    },
    warn(id: string, message: string) {
      const task = tasks.get(id)
      if (task) update({ ...task, warning: { message } })
    },
    rowProgress(id: string, message: string) {
      const task = tasks.get(id)
      if (task) update({ ...task, rowProgress: message })
    },
    stop(owner: Owner, id?: string) {
      const task = ownedTask(owner, id)
      if (!task || task.stopping) return
      update({ ...task, stopping: true })
      if (task.accepted) void sendStop(task.id)
    },
    async approve(owner: Owner, id?: string) {
      const task = ownedTask(owner, id)
      if (!task?.warning || task.confirming || task.stopping) return
      const { id: taskId, warning } = task
      update({ ...task, confirming: true })
      try {
        await control.approve_probe(taskId)
        const current = tasks.get(taskId)
        if (current?.warning === warning) update({ ...current, warning: null })
      } catch (err) {
        tasks.get(taskId)?.onError(err)
      } finally {
        const current = tasks.get(taskId)
        if (current) update({ ...current, confirming: false })
      }
    },
    finish(id: string) {
      if (tasks.delete(id)) publish([...tasks.values()])
    },
  }
}
