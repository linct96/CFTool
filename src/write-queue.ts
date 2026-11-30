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
export function createWriter<T = string>(write: (value: T) => Promise<void>) {
  let saved: T | undefined, requested: T | undefined, pending: Promise<void> | undefined
  function flush() {
    if (pending) return pending
    if (requested === saved || requested === undefined) return Promise.resolve()
    pending = (async () => {
      try {
        while (saved !== requested) {
          const value: T = requested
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
    seed(value: T) {
      saved = requested = value
    },
    save(value: T) {
      requested = value
      return flush()
    },
    flush,
  }
}
