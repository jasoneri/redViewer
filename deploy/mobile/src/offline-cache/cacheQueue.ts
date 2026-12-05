/**
 * Offline cache task queue.
 *
 * Why this exists: `cacheManifest` streams a 20–50 MB chapter through `fetch` + IndexedDB.
 * Running that inside a click handler meant the promise lived for the whole chapter, and the
 * only feedback channel was one global `busy` string — so while a chapter downloaded, every
 * shelf and detail control was disabled. Batch caching made it worse: N chapters, N global
 * locks, and one full-tree re-render per page.
 *
 * Here the download moves off the interaction path. Enqueueing returns immediately; a single
 * module-level loop consumes tasks serially and reports progress through a subscription that
 * components narrow to one id.
 *
 * Deliberate limits (see `.trellis/tasks/10-30-mobile-offline-cache-task-queue/prd.md`):
 * - in-memory only: a killed app drops waiting tasks, and a half-downloaded chapter stays
 *   `partial` in `PAGE_STORE`, which is the state a failed page already produces;
 * - serial: one chapter at a time. Concurrency would multiply IndexedDB transactions and blob
 *   memory for no throughput gain on a LAN link;
 * - transport-agnostic: each task carries the `runner` it was enqueued with, so the queue never
 *   imports `mobileStore` and a batch keeps the backend URL it started against.
 *
 * Identity, not id, is the unit of bookkeeping. A task object is created per enqueue and the
 * loop only ever removes *that object*. Keying removal on `id` looks equivalent and is not: after
 * `cancelAll()` the aborted task can still be settling (a manifest request and an IndexedDB put do
 * not honour the signal), and if the user re-queues the same chapter in that window, an id-keyed
 * filter would delete the fresh task and silently download nothing.
 */

export type CacheTaskPhase = 'queued' | 'running'

export type CacheTask = {
  id: string
  book: string
  ep: string
  title: string
  phase: CacheTaskPhase
  /** Pages committed so far; 0 until the first page of a running task lands. */
  done: number
  /** Page count from the manifest; 0 until that task's manifest resolves. */
  total: number
}

export type CacheQueueSnapshot = {
  tasks: CacheTask[]
  pendingCount: number
}

export type CacheTaskInput = Pick<CacheTask, 'id' | 'book' | 'ep' | 'title'>

/** Runs one chapter. Must reject on failure and honour `signal`. */
export type CacheTaskRunner = (
  task: CacheTaskInput,
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
) => Promise<void>

export type EnqueueResult = { added: number; skipped: number }

export type DrainResult = {
  done: number
  failed: number
  /**
   * One message per failed chapter, in the order they failed.
   *
   * The caller shows a count plus the first message. Collapsing failures to a bare number was
   * tried and rejected: a 404 chapter, a manifest 500 and a full IndexedDB all became "失败 1 章",
   * which leaves the user no way to tell a broken book from a full disk.
   */
  errors: string[]
}

type QueuedTask = CacheTask & { runner: CacheTaskRunner }

const EMPTY_SNAPSHOT: CacheQueueSnapshot = { tasks: [], pendingCount: 0 }

let tasks: QueuedTask[] = []
let controller: AbortController | null = null
let pumping = false
/** True between `cancelAll()` and the next `enqueue()`; suppresses the drain report. */
let cancelled = false
let batchDone = 0
let batchFailed = 0
let batchErrors: string[] = []

// Cached identity: `useSyncExternalStore` loops forever if the snapshot getter returns a fresh
// object on every call. Rebuild only when something observable actually changed.
let snapshot: CacheQueueSnapshot = EMPTY_SNAPSHOT
let snapshotDirty = false

const listeners = new Set<() => void>()
const drainListeners = new Set<(result: DrainResult) => void>()

function rebuildSnapshot(): CacheQueueSnapshot {
  if (!snapshotDirty) return snapshot
  snapshot = {
    tasks: tasks.map(({ runner: _runner, ...task }) => ({ ...task })),
    pendingCount: tasks.reduce((total, task) => total + (task.phase === 'queued' ? 1 : 0), 0),
  }
  snapshotDirty = false
  return snapshot
}

function notify() {
  snapshotDirty = true
  for (const listener of Array.from(listeners)) listener()
}

/** Subscribe to any queue change. Returns the unsubscribe function. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Current queue state. Stable identity between changes. */
export function getSnapshot(): CacheQueueSnapshot {
  return rebuildSnapshot()
}

/** Runs once per drained batch. Returns the unsubscribe function. */
export function onDrain(listener: (result: DrainResult) => void): () => void {
  drainListeners.add(listener)
  return () => {
    drainListeners.delete(listener)
  }
}

/**
 * Add tasks and start consuming them.
 *
 * Duplicate ids (queued or running) are skipped, so re-tapping "cache" on a chapter already in
 * flight is a no-op rather than a second download of the same bytes.
 *
 * A "batch" is one run from an empty queue back to empty: counters reset on the enqueue that
 * finds the queue empty, so two overlapping selections are reported as one summary rather than
 * one summary per click.
 */
export function enqueue(inputs: CacheTaskInput[], runner: CacheTaskRunner): EnqueueResult {
  if (!tasks.length) {
    batchDone = 0
    batchFailed = 0
    batchErrors = []
  }
  cancelled = false

  const known = new Set(tasks.map((task) => task.id))
  const unique: CacheTaskInput[] = []
  for (const input of inputs) {
    if (!input.id || known.has(input.id)) continue
    known.add(input.id)
    unique.push(input)
  }
  if (!unique.length) return { added: 0, skipped: inputs.length }

  tasks = [
    ...tasks,
    ...unique.map((input) => ({ ...input, phase: 'queued' as const, done: 0, total: 0, runner })),
  ]
  notify()
  void pump()
  return { added: unique.length, skipped: inputs.length - unique.length }
}

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  try {
    for (;;) {
      const task = tasks.find((row) => row.phase === 'queued')
      if (!task) break
      task.phase = 'running'
      // Local references: the module-level `controller` can be replaced by a re-enqueue while this
      // task is settling, and reading it after the await would then describe a different task.
      const taskController = new AbortController()
      controller = taskController
      notify()
      let aborted = false
      try {
        await task.runner(
          { id: task.id, book: task.book, ep: task.ep, title: task.title },
          taskController.signal,
          (done, total) => {
            // Only write into the task this progress belongs to; a stale callback must not paint
            // numbers onto a newer task that happens to share the id.
            if (tasks.includes(task)) {
              task.done = done
              task.total = total
              notify()
            }
          },
        )
        if (taskController.signal.aborted) aborted = true
        else batchDone += 1
      } catch (error) {
        aborted = isAbortError(error)
        if (!aborted) {
          batchFailed += 1
          batchErrors.push(describeFailure(task, error))
        }
      } finally {
        if (controller === taskController) controller = null
        // Remove this object, not every task with its id (see the module comment).
        tasks = tasks.filter((row) => row !== task)
        notify()
      }
      // A cancel drops everything that was queued at that moment. Tasks enqueued after it form a
      // new batch and are picked up by the next iteration, so the loop never reports a drain.
      if (aborted && !tasks.length) break
    }
  } finally {
    pumping = false
    if (tasks.length) {
      // Tasks arrived while the last await was settling: keep the single consumer running.
      void pump()
      return
    }
    if (cancelled) {
      cancelled = false
      return
    }
    const result: DrainResult = { done: batchDone, failed: batchFailed, errors: [...batchErrors] }
    for (const listener of Array.from(drainListeners)) {
      try {
        listener(result)
      } catch {
        // A throwing drain handler must not wedge the queue for the next batch.
      }
    }
  }
}

/**
 * One line per failed chapter: `title：reason`, clipped.
 *
 * The reason is clipped because `apiGet` folds the whole response body into the message and a
 * backend error page is not a sentence. The toast already clamps to three lines, but trimming
 * here keeps the queue snapshot small and the log readable.
 */
function describeFailure(task: QueuedTask, error: unknown): string {
  const label = task.title || task.id
  const reason = error instanceof Error ? error.message : String(error)
  const clipped = reason.replace(/\s+/g, ' ').trim().slice(0, 160)
  return clipped ? `${label}：${clipped}` : label
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * Drop every waiting task and abort the running one.
 *
 * The running task's partly written pages stay: its meta row is `partial`, which the shelf
 * already renders and the reader already understands.
 */
export function cancelAll(): void {
  if (!tasks.length && !controller) return
  cancelled = true
  controller?.abort()
  tasks = []
  batchDone = 0
  batchFailed = 0
  batchErrors = []
  notify()
}

/** Test-only: wipe every bit of state, including the listener lists. */
export function __resetCacheQueueForTests(): void {
  controller?.abort()
  controller = null
  tasks = []
  pumping = false
  cancelled = false
  batchDone = 0
  batchFailed = 0
  batchErrors = []
  snapshot = EMPTY_SNAPSHOT
  snapshotDirty = false
  listeners.clear()
  drainListeners.clear()
}
