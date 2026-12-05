/**
 * Narrow React bindings for the offline cache queue.
 *
 * Every hook here returns a **primitive** from `useSyncExternalStore`, so committing one page
 * only re-renders the small leaf that displays that number. That is the whole reason the queue
 * does not live in App state: the previous `cacheProgress` record was rewritten once per page
 * and re-rendered the entire shelf tree, which is what made batch caching feel frozen.
 */
import { useSyncExternalStore } from 'react'
import { getSnapshot, subscribe, type CacheTask, type CacheTaskPhase } from './cacheQueue'

function phaseOf(tasks: CacheTask[], id: string): CacheTaskPhase | null {
  for (const task of tasks) if (task.id === id) return task.phase
  return null
}

/** Phase of one chapter's cache task, or `null` when it is not in the queue. */
export function useCacheTaskPhase(id: string): CacheTaskPhase | null {
  return useSyncExternalStore(subscribe, () => phaseOf(getSnapshot().tasks, id))
}

/** `排队` while waiting, `done/total` while downloading, `''` when not queued. */
export function useCacheProgressLabel(id: string): string {
  return useSyncExternalStore(subscribe, () => {
    const task = getSnapshot().tasks.find((row) => row.id === id)
    if (!task) return ''
    if (task.phase === 'queued') return '排队'
    return task.total > 0 ? `${task.done}/${task.total}` : ''
  })
}

/**
 * Aggregate phase for a *set* of chapters, used by a series shelf tile.
 *
 * A series tile is keyed by the series id, but the queue stores chapter ids, so the tile has to
 * ask on behalf of its episodes. `running` wins over `queued`: if anything is actually moving,
 * that is the state worth reporting. The returned value only changes when a task enters or
 * leaves the queue, so a page commit does not re-render the tile.
 */
export function useSeriesCacheTaskPhase(ids: string[]): CacheTaskPhase | null {
  return useSyncExternalStore(subscribe, () => {
    if (!ids.length) return null
    const wanted = new Set(ids)
    let queued = false
    for (const task of getSnapshot().tasks) {
      if (!wanted.has(task.id)) continue
      if (task.phase === 'running') return 'running'
      queued = true
    }
    return queued ? 'queued' : null
  })
}

/**
 * How many of `ids` are in the queue.
 *
 * Safe with an inline array: the subscriber closure is recreated per render, but `subscribe` is a
 * stable module function, so no resubscription happens; only the count is compared. The count
 * changes on queue membership changes only, never per page.
 */
export function useCacheTaskCount(ids: string[]): number {
  return useSyncExternalStore(subscribe, () => {
    if (!ids.length) return 0
    const wanted = new Set(ids)
    let total = 0
    for (const task of getSnapshot().tasks) if (wanted.has(task.id)) total += 1
    return total
  })
}

/** Drawer summary. Splits pending/running so the per-page label only re-renders the card. */
export function useCacheQueueSummary(): { pending: number; runningLabel: string; total: number } {
  const pending = useSyncExternalStore(subscribe, () => getSnapshot().pendingCount)
  const total = useSyncExternalStore(subscribe, () => getSnapshot().tasks.length)
  const runningLabel = useSyncExternalStore(subscribe, () => {
    const running = getSnapshot().tasks.find((row) => row.phase === 'running')
    if (!running) return ''
    return running.total > 0 ? `${running.done}/${running.total}` : '准备中'
  })
  return { pending, runningLabel, total }
}
