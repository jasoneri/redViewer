/**
 * R9 progress-conflict merge state machine — pure functions, zero DOM / framework deps.
 *
 * The backend answers `POST /mobile/progress` with 409 whenever the incoming row is not
 * strictly newer than the stored row (`backend/api/routes/mobile.py`): first against the
 * same device's row, then against the latest row of any other device. So the split point
 * is `server_progress.device_id === ownDeviceId` — an exact fact, not a heuristic.
 *
 * Everything here is deterministic and side-effect free so both devices can run the same
 * merge locally and converge on one row. Storage (conflict side-table, replay wiring) is
 * handled elsewhere; this module only decides "which row wins, and why".
 */
import type { Progress } from '../mobileStore'

export type MergeResult = {
  /** Row that should survive the conflict (a shallow copy; inputs are never mutated). */
  merged: Progress
  /** Human-readable trace of the decision — persisted as the `migration_note` equivalent. */
  note: string
}

export type RetryDecision = {
  /**
   * `give-up` — another device is actively advancing; keep both rows for the UI.
   * `server-won` — the merge verdict adopted the server row (or converged onto it);
   * close the conflict without any push. `repush` — the local side won the merge;
   * POST `next` once with the clamped timestamp.
   */
  action: 'give-up' | 'server-won' | 'repush'
  /** For `repush` this is the row to POST; for the other actions the surviving row. */
  next: Progress
}

/**
 * Merge a local (pending) row with the server row returned in a 409 `server_progress`.
 *
 * Rules (PRD v7 R9):
 * 1. Same device (`server.device_id === ownDeviceId`): adopt the server row — within one
 *    device the server's LWW order is the user's real intent. Sole exception: a locally
 *    `completed` chapter must not regress; keep it and mark it for repush.
 * 2. Cross-device: `completed` never regresses, regardless of timestamps.
 * 3. Cross-device, same completion state: newer `updated_at` wins.
 * 4. `updated_at` tie: the further image anchor (`page_index`) wins.
 * 5. Full tie: take the server side, so two devices merging the same server row converge.
 *
 * Assumes both rows describe the same book/ep and that `updated_at` is numeric — the
 * 409 triple check (`status === 409` && `detail.code === 'progress_conflict'` &&
 * numeric `server_progress.updated_at`) is the caller's precondition.
 */
export function mergeConflict(local: Progress, server: Progress, ownDeviceId: string): MergeResult {
  // Rule 1 — same device.
  if (server.device_id === ownDeviceId) {
    if (local.status === 'completed' && server.status !== 'completed') {
      return {
        merged: { ...local },
        note: 'same-device: local completed kept, repush required (status must not regress)',
      }
    }
    return {
      merged: { ...server },
      note: 'same-device: adopted server row (server LWW is the local intent order)',
    }
  }

  // Rule 2 — completed never regresses, in either direction.
  if (local.status === 'completed' && server.status !== 'completed') {
    return {
      merged: { ...local },
      note: 'cross-device: local completed wins (completed must not regress)',
    }
  }
  if (server.status === 'completed' && local.status !== 'completed') {
    return {
      merged: { ...server },
      note: 'cross-device: server completed wins (completed must not regress)',
    }
  }

  // Rule 3 — last-write-wins on updated_at.
  if (local.updated_at > server.updated_at) {
    return { merged: { ...local }, note: 'cross-device: local updated_at newer' }
  }
  if (server.updated_at > local.updated_at) {
    return { merged: { ...server }, note: 'cross-device: server updated_at newer' }
  }

  // Rule 4 — updated_at tie: further image anchor wins.
  if (local.page_index > server.page_index) {
    return {
      merged: { ...local },
      note: 'cross-device: updated_at tie, local page_index (image anchor) further',
    }
  }
  if (server.page_index > local.page_index) {
    return {
      merged: { ...server },
      note: 'cross-device: updated_at tie, server page_index (image anchor) further',
    }
  }

  // Rule 5 — full tie: server wins, which is what makes two devices converge.
  return {
    merged: { ...server },
    note: 'cross-device: full tie, adopted server row (converges on both devices)',
  }
}

/**
 * Decide what to do once the replay retry budget is exhausted.
 *
 * `serverMoved` must be computed by the caller as "the server row's `updated_at` differs
 * from the one recorded when the conflict was first seen" — i.e. another device is still
 * actively moving forward. Repushing then would overwrite real progress, so give up and
 * keep the conflict record for the UI.
 *
 * When the server row is static, the decision must still respect the merge verdict
 * (`mergeConflict`): if the merge adopted the server row, repushing the loser would
 * resurrect stale progress (page_index regressions, `completed` overwritten by
 * `reading`) — those conflicts simply close with the server row and never repush.
 * Only a local-side win is worth one clamped push: `updated_at` up to the server row
 * so the backend's strict-`>` comparison (server.updated_at > incoming → 409) lets the
 * equality through. Never reset the timestamp to `Date.now()` — that would falsely
 * claim the user just read here and would stomp another device's real progress.
 */
export function decideAfterRetryLimit(
  serverMoved: boolean,
  local: Progress,
  server: Progress,
  merged: Progress,
): RetryDecision {
  if (serverMoved) {
    return {
      action: 'give-up',
      // Give up without losing the local row; the conflict record keeps both sides.
      next: { ...local },
    }
  }
  // The merge already adopted the server row (or converged onto it): repushing any
  // other payload would only undo the verdict. Nothing to push — the conflict closes.
  if (!mergedNeedsRepush(merged, server)) {
    return {
      action: 'server-won',
      next: { ...merged },
    }
  }
  return {
    action: 'repush',
    next: { ...merged, updated_at: Math.max(merged.updated_at, server.updated_at) },
  }
}

/** 409 replay ceiling: after this many conflicts on one chapter, stop auto-retrying. */
export const CONFLICT_MAX_ATTEMPTS = 3

/** Per-chapter bookkeeping persisted in the conflict store (`conflictStore.ts`). */
export type ConflictAttemptState = {
  attempts: number
  last_server_updated_at: number
}

export type ConflictAttemptPlan = {
  /** 1-based attempt counter after this 409. */
  attempts: number
  /** Server row timestamp observed by this 409 — persist it even while not exhausted. */
  last_server_updated_at: number
  /** The server row changed since the previous observation → another device is advancing. */
  serverMoved: boolean
  /** `attempts` reached `maxAttempts`: the caller must run the give-up / repush decision. */
  exhausted: boolean
}

/**
 * Advance the per-chapter attempt bookkeeping on every 409 (PRD R9 放弃二分 baseline).
 *
 * `serverMoved` compares the incoming `server.updated_at` with the timestamp recorded by
 * the PREVIOUS conflict — i.e. "did another device advance between two replay attempts".
 * That is precisely the signal `decideAfterRetryLimit` needs once `exhausted` is reached:
 * moved → give up, static → clamp and repush once.
 */
export function advanceConflictAttempt(
  previous: ConflictAttemptState | null,
  server: Progress,
  maxAttempts: number = CONFLICT_MAX_ATTEMPTS,
): ConflictAttemptPlan {
  const attempts = (previous?.attempts ?? 0) + 1
  return {
    attempts,
    last_server_updated_at: server.updated_at,
    serverMoved: previous !== null && previous.last_server_updated_at !== server.updated_at,
    exhausted: attempts >= maxAttempts,
  }
}

/**
 * True when the merged row differs from the server row, i.e. the conflict can only close
 * by pushing the merged payload back (the local side won the merge). An adopted server
 * row or a full tie needs no repush.
 */
export function mergedNeedsRepush(merged: Progress, server: Progress): boolean {
  return (
    merged.book !== server.book ||
    merged.ep !== server.ep ||
    merged.device_id !== server.device_id ||
    merged.page_index !== server.page_index ||
    merged.scroll_top !== server.scroll_top ||
    merged.reading_mode !== server.reading_mode ||
    merged.status !== server.status ||
    merged.updated_at !== server.updated_at
  )
}