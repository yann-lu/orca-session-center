// Links supervised worker dispatches back to their dispatching main conversation.
// `orca worktree ps` only shows Orca-managed worktrees; workers started in a plain git worktree
// (e.g. `wt/<repo>/<branch>` not registered in Orca) never appear there, so ps has no
// `parentPaneKey` / `activity.childOf` / `run:` coordinator link for them. `orchestration worker-list`
// still reports those workers, and `orchestration dispatch-show --task <taskId>` exposes the
// structured `creator_orca_session_id` / `assignee_orca_session_id` pair used here.

export interface WorkerDispatchProjection {
  outcome?: string | null
  stage?: {
    worker?: string | null
    dispatch?: string | null
    detail?: string | null
    activity?: string | null
  } | null
  liveness?: { verdict?: string | null } | null
}

export interface WorkerRowLike {
  dispatchId?: string | null
  taskId?: string | null
  runId?: string | null
  workerState?: string | null
  dispatchStatus?: string | null
  agentTerminalHandle?: string | null
  terminal?: string | null
  resource?: {
    terminalHandle?: string | null
    endpointIncarnation?: string | null
    originDispatchId?: string | null
    ownerDispatchId?: string | null
    priorOwnerDispatchIds?: string[] | null
  } | null
  projection?: WorkerDispatchProjection | null
}

export interface WorkerDispatchLink {
  workerSessionId: string
  creatorSessionId: string
  dispatchId?: string
}

export interface DispatchLinkProbe {
  taskId: string
  workerSessionId: string
}

export interface RawDispatchShowResult {
  dispatch?: {
    id?: string | null
    task_id?: string | null
    taskId?: string | null
    assignee_orca_session_id?: string | null
    assignee_pane_key?: string | null
    creator_orca_session_id?: string | null
    creator_handle?: string | null
    creator_pane_key?: string | null
    status?: string | null
  } | null
}

const MAX_DISPATCH_LINK_PROBES = 12

function lower(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase()
}

/** Normalizes a session id or `orca_session_id:`/`chat:` handle into a bare session id. */
export function cleanDispatchSessionId(value: string | null | undefined): string {
  let clean = (value || '').trim()
  clean = clean.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim()
  if (!clean || !/^[a-z0-9-]{8,}$/i.test(clean)) return ''
  return clean.toLowerCase()
}

/** Extracts `<orcaSessionId>` from a structured pane key (`structured-agent-session-<uuid>:<convId>`). */
export function extractDispatchPaneSessionId(paneKey: string | null | undefined): string {
  const m = (paneKey || '').trim().match(/^structured-agent-session-([a-z0-9-]+)(?::|$)/i)
  return m ? m[1].toLowerCase() : ''
}

/** Extracts `<uuid>` from a supervised worker endpoint incarnation (`structured:<uuid>`). */
export function extractIncarnationSessionId(incarnation: string | null | undefined): string {
  const m = (incarnation || '').trim().match(/^structured:([a-z0-9-]+)$/i)
  return m ? m[1].toLowerCase() : ''
}

/** Session id of the worker living in one `worker-list` row, derived from its endpoint incarnation. */
export function workerSessionIdFromRow(row: WorkerRowLike): string {
  return extractIncarnationSessionId(row.resource?.endpointIncarnation)
}

/**
 * True when a supervised worker row has settled (its dispatch/worker reached a terminal state).
 * A settled row is never treated as a running subtask even if it still carries an old `dispatched` status.
 */
/**
 * True when a supervised worker row has settled: its dispatch/worker reached a terminal state, or
 * its process already exited (`liveness: exited`). A settled row is never counted as running even
 * if the chat session's own `state` still lingers on `working`, or the row still carries a stale
 * `ready`/`dispatched` status.
 */
export function isSupervisedWorkerRowSettled(row: WorkerRowLike): boolean {
  const outcome = lower(row.projection?.outcome)
  if (outcome === 'succeeded' || outcome === 'failed' || outcome === 'stopped' || outcome === 'cancelled') return true
  const liveness = lower(row.projection?.liveness?.verdict)
  if (liveness === 'exited') return true
  const workerState = lower(row.workerState)
  if (
    workerState === 'succeeded' ||
    workerState === 'failed' ||
    workerState === 'stopped' ||
    workerState === 'abandoned' ||
    workerState === 'stop_unknown' ||
    workerState === 'stopping'
  ) {
    return true
  }
  const dispatchStatus = lower(row.dispatchStatus)
  if (dispatchStatus === 'completed' || dispatchStatus === 'failed' || dispatchStatus === 'stopped') return true
  return false
}

/**
 * True when a `worker-list` row describes a worker that is actually still running.
 * Uses the structured projection (`stage.activity` / `liveness.verdict` / `outcome`) first so stale
 * `ready`/`dispatched` rows whose process already exited (`liveness: exited`) are never counted,
 * then falls back to legacy row fields when the projection is absent.
 */
export function isSupervisedWorkerRowRunning(row: WorkerRowLike): boolean {
  if (isSupervisedWorkerRowSettled(row)) return false
  const hasProjection = Boolean(row.projection?.stage || row.projection?.liveness || row.projection?.outcome)
  if (hasProjection) {
    const activity = lower(row.projection?.stage?.activity)
    if (activity === 'working' || activity === 'waiting' || activity === 'blocked' || activity === 'active') return true
    // A just-started dispatch may not report an activity yet: trust live process evidence.
    return lower(row.projection?.liveness?.verdict) === 'live' && lower(row.projection?.outcome) === 'in_progress'
  }
  const workerState = lower(row.workerState)
  const dispatchStatus = lower(row.dispatchStatus)
  if (workerState === 'starting' || workerState === 'ready' || workerState === 'running') return true
  return dispatchStatus === 'dispatched' || dispatchStatus === 'pending'
}

/**
 * Picks the task ids whose dispatch metadata should be read via `dispatch-show`: rows whose worker
 * is still running, or non-settled rows whose worker session is still listed as active in
 * `orca agent list` (covers a worker whose worker-list projection lags behind its live chat state).
 */
export function collectDispatchLinkProbeTasks(
  workers: readonly WorkerRowLike[],
  activeSessionIds: ReadonlySet<string>,
  limit = MAX_DISPATCH_LINK_PROBES
): DispatchLinkProbe[] {
  const byTask = new Map<string, DispatchLinkProbe & { running: boolean }>()
  for (const row of workers) {
    const taskId = (row.taskId || '').trim()
    if (!taskId) continue
    if (isSupervisedWorkerRowSettled(row)) continue
    const workerSessionId = workerSessionIdFromRow(row)
    const running = isSupervisedWorkerRowRunning(row)
    const sessionActive = Boolean(workerSessionId && activeSessionIds.has(workerSessionId))
    if (!running && !sessionActive) continue
    const existing = byTask.get(taskId)
    if (!existing || (running && !existing.running)) {
      byTask.set(taskId, { taskId, workerSessionId, running })
    }
    if (byTask.size >= limit && !byTask.has(taskId)) break
  }
  return [...byTask.values()].slice(0, limit).map(({ taskId, workerSessionId }) => ({ taskId, workerSessionId }))
}

/**
 * Parses one `orchestration dispatch-show --task <taskId> --json` result into a worker -> creator
 * session link. Prefers structured session id fields, then pane keys, then the fallback worker session
 * id from the `worker-list` row.
 */
export function parseWorkerDispatchLink(raw: unknown, fallbackWorkerSessionId?: string): WorkerDispatchLink | null {
  const dispatch = (raw as RawDispatchShowResult | null)?.dispatch
  if (!dispatch) return null
  // The caller's running worker row incarnation is authoritative for which session is running now;
  // a task retried on another session keeps the same creator, so only the creator comes from dispatch-show.
  const workerSessionId =
    cleanDispatchSessionId(fallbackWorkerSessionId) ||
    cleanDispatchSessionId(dispatch.assignee_orca_session_id) ||
    extractDispatchPaneSessionId(dispatch.assignee_pane_key)
  const creatorSessionId =
    cleanDispatchSessionId(dispatch.creator_orca_session_id) ||
    extractDispatchPaneSessionId(dispatch.creator_pane_key) ||
    cleanDispatchSessionId(dispatch.creator_handle)
  if (!workerSessionId || !creatorSessionId || workerSessionId === creatorSessionId) return null
  const dispatchId = (dispatch.id || '').trim()
  return {
    workerSessionId,
    creatorSessionId,
    ...(dispatchId ? { dispatchId } : {})
  }
}
