// Serialize user intents, including reads that must observe earlier writes.
export function createQueue() {
  let tail = Promise.resolve()
  return function enqueue<T>(action: () => Promise<T>) {
    const next = tail.then(action)
    tail = next.then(
      () => {},
      () => {},
    )
    return next
  }
}

// Coalesce committed snapshots, never changes still being typed.
export function createWriter(write: (value: string) => Promise<void>) {
  let saved: string | undefined, requested: string | undefined, pending: Promise<void> | undefined
  function flush() {
    if (pending) return pending
    if (requested === saved || requested === undefined) return Promise.resolve()
    pending = (async () => {
      try {
        while (saved !== requested) {
          const value: string = requested
          try {
            await write(value)
            saved = value
          } catch (err) {
            if (value === requested) throw err
          }
        }
      } finally {
        pending = undefined
      }
    })()
    return pending
  }
  return {
    seed(value: string) {
      saved = requested = value
    },
    save(value: string) {
      requested = value
      return flush()
    },
    flush,
  }
}
