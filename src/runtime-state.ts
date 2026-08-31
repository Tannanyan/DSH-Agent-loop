/**
 * Pure v2 runtime-control state for DSH-Agent-loop.
 *
 * This module deliberately has no Cordis, DSH, filesystem, timer, or random-id
 * dependencies. Callers own locking and persistence, inject `now` plus stable
 * attempt/lease ids, apply one transition, then persist the returned value.
 * Keeping this layer pure makes lease and retry correctness testable without a
 * live model or subagent runtime.
 * @module dsh-agent-loop/runtime-state
 */

/** A task's durable business outcome. Runtime phases are derived separately. */
export type RuntimeTaskOutcome = 'open' | 'completed' | 'failed' | 'cancelled'

/** A task's derived orchestration phase. */
export type RuntimeTaskPhase =
  | 'blocked'
  | 'ready'
  | 'leased'
  | 'running'
  | 'stopping'
  | 'retry_wait'
  | 'needs_attention'
  | 'terminal'

/** One execution attempt's lifecycle. */
export type RuntimeAttemptStatus =
  | 'leased'
  | 'running'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'interrupted'
  | 'abandoned'

/** How safely a failed attempt can be repeated. */
export type TaskExecutionMode = 'read_only' | 'workspace_write' | 'external_side_effect'

/** Persistent membership, intentionally separate from derived activity. */
export type RuntimeMemberStatus = 'active' | 'removed'

/** Derived member activity presented to the captain/UI. */
export type RuntimeMemberActivity = 'idle' | 'working' | 'stopping' | 'unavailable' | 'removed'

/** Terminal task result used for handoff and integration. */
export interface RuntimeTaskResult {
  summary: string
  artifacts: string[]
  checks: string[]
  unresolved: string[]
}

/** Why an open task cannot be retried automatically. */
export interface RuntimeTaskAttention {
  reason: string
  attemptId: string
  createdAt: number
}

/** One immutable-in-history execution attempt. */
export interface RuntimeTaskAttempt {
  id: string
  number: number
  assignee: string
  status: RuntimeAttemptStatus
  leaseId: string
  leasedAt: number
  startDeadlineAt: number
  startedAt?: number
  runDeadlineAt?: number
  lastProgressAt?: number
  stopRequestedAt?: number
  pendingTerminalStatus?: 'timed_out' | 'interrupted'
  endedAt?: number
  failureKind?: string
  failureMessage?: string
}

/** Runtime-control projection for one task. */
export interface RuntimeTaskRecord {
  id: string
  dependencies: string[]
  outcome: RuntimeTaskOutcome
  executionMode: TaskExecutionMode
  assignee?: string
  attempts: RuntimeTaskAttempt[]
  nextAttemptAt?: number
  attention?: RuntimeTaskAttention
  result?: RuntimeTaskResult
}

/** Minimal member record required by the pure scheduler. */
export interface RuntimeMemberRecord {
  name: string
  status: RuntimeMemberStatus
}

/** Minimal team record required by the pure scheduler. */
export interface RuntimeTeamRecord {
  schemaVersion: 2
  members: RuntimeMemberRecord[]
  tasks: RuntimeTaskRecord[]
}

/** Runtime-control defaults confirmed for the first implementation. */
export interface RuntimePolicy {
  monitorIntervalMs: number
  startAckTimeoutMs: number
  maxAttemptRuntimeMs: number
  completionGraceMs: number
  maxAttempts: number
  retryDelaysMs: readonly number[]
  stallTimeoutMs: number
  maxTokensPerAttempt?: number
}

export const DEFAULT_RUNTIME_POLICY: RuntimePolicy = {
  monitorIntervalMs: 2_000,
  startAckTimeoutMs: 30_000,
  maxAttemptRuntimeMs: 600_000,
  completionGraceMs: 5_000,
  maxAttempts: 3,
  retryDelaysMs: [2_000, 8_000],
  stallTimeoutMs: 120_000,
}

/** Stable ids supplied by the persistence/integration layer. */
export interface RuntimeLeaseIds {
  attemptId: string
  leaseId: string
}

/** Conditions that make an automatic retry safe. */
export interface RuntimeRetrySafety {
  workspaceIsolated?: boolean
  idempotentExternalOperation?: boolean
}

/** Error with a stable machine-readable code for tool adapters and tests. */
export class RuntimeStateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'RuntimeStateError'
  }
}

const ACTIVE_ATTEMPT_STATUSES: readonly RuntimeAttemptStatus[] = ['leased', 'running', 'stopping']
const TERMINAL_ATTEMPT_STATUSES: readonly RuntimeAttemptStatus[] = [
  'succeeded', 'failed', 'timed_out', 'interrupted', 'abandoned',
]

/** Whether an attempt still owns the task lease. */
export function isActiveRuntimeAttempt(attempt: RuntimeTaskAttempt): boolean {
  return ACTIVE_ATTEMPT_STATUSES.includes(attempt.status)
}

/** The only active attempt of a task, or undefined. Invalid duplicates are rejected. */
export function activeRuntimeAttempt(task: RuntimeTaskRecord): RuntimeTaskAttempt | undefined {
  const active = task.attempts.filter(isActiveRuntimeAttempt)
  if (active.length > 1) {
    throw new RuntimeStateError('MULTIPLE_ACTIVE_ATTEMPTS', `task ${task.id} has multiple active attempts`)
  }
  return active[0]
}

/** Derive a task phase from durable facts at one instant. */
export function runtimeTaskPhase(
  task: RuntimeTaskRecord,
  tasks: readonly RuntimeTaskRecord[],
  now: number,
): RuntimeTaskPhase {
  requireFiniteTimestamp(now, 'phase time')
  if (task.outcome !== 'open') return 'terminal'
  const active = activeRuntimeAttempt(task)
  if (active?.status === 'stopping') return 'stopping'
  if (active?.status === 'running') return 'running'
  if (active?.status === 'leased') return 'leased'
  if (task.attention !== undefined) return 'needs_attention'
  if (task.nextAttemptAt !== undefined && task.nextAttemptAt > now) return 'retry_wait'
  const byId = new Map(tasks.map((candidate) => [candidate.id, candidate]))
  const blocked = task.dependencies.some((dependencyId) => byId.get(dependencyId)?.outcome !== 'completed')
  return blocked ? 'blocked' : 'ready'
}

/** Derive member activity from active leases; runtime availability is an observation override. */
export function runtimeMemberActivity(
  team: RuntimeTeamRecord,
  memberName: string,
  runtimeAvailable = true,
): RuntimeMemberActivity {
  const member = team.members.find((candidate) => candidate.name === memberName)
  if (member === undefined) {
    throw new RuntimeStateError('MEMBER_NOT_FOUND', `runtime member "${memberName}" does not exist`)
  }
  if (member.status === 'removed') return 'removed'
  if (!runtimeAvailable) return 'unavailable'
  const attempts = team.tasks
    .flatMap((task) => task.attempts)
    .filter((attempt) => attempt.assignee === memberName && isActiveRuntimeAttempt(attempt))
  if (attempts.length > 1) {
    throw new RuntimeStateError('MEMBER_OVERCOMMITTED', `member "${memberName}" has multiple active attempts`)
  }
  if (attempts[0]?.status === 'stopping') return 'stopping'
  return attempts.length === 1 ? 'working' : 'idle'
}

/** Tasks ready to receive a lease, in the team's stable task order. */
export function readyRuntimeTaskIds(team: RuntimeTeamRecord, now: number): string[] {
  return team.tasks
    .filter((task) => runtimeTaskPhase(task, team.tasks, now) === 'ready')
    .map((task) => task.id)
}

/** Acquire one exclusive task lease for one idle member. */
export function acquireRuntimeTaskLease(
  team: RuntimeTeamRecord,
  input: {
    taskId: string
    assignee: string
    now: number
    ids: RuntimeLeaseIds
    policy?: RuntimePolicy
  },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  assertRuntimePolicy(policy)
  requireFiniteTimestamp(input.now, 'lease time')
  assertRuntimeTeam(team, policy)
  requireNonEmpty(input.ids.attemptId, 'attempt id')
  requireNonEmpty(input.ids.leaseId, 'lease id')
  if (team.tasks.some((task) => task.attempts.some((attempt) => attempt.id === input.ids.attemptId))) {
    throw new RuntimeStateError('ATTEMPT_ID_TAKEN', `attempt id "${input.ids.attemptId}" is already in use`)
  }
  if (team.tasks.some((task) => task.attempts.some((attempt) => attempt.leaseId === input.ids.leaseId))) {
    throw new RuntimeStateError('LEASE_ID_TAKEN', `lease id "${input.ids.leaseId}" is already in use`)
  }
  const member = team.members.find((candidate) => candidate.name === input.assignee)
  if (member === undefined || member.status !== 'active') {
    throw new RuntimeStateError('MEMBER_NOT_ACTIVE', `member "${input.assignee}" is not active`)
  }
  if (runtimeMemberActivity(team, input.assignee) !== 'idle') {
    throw new RuntimeStateError('MEMBER_BUSY', `member "${input.assignee}" already owns an active attempt`)
  }
  const task = requireRuntimeTask(team, input.taskId)
  const phase = runtimeTaskPhase(task, team.tasks, input.now)
  if (phase !== 'ready') {
    throw new RuntimeStateError('TASK_NOT_READY', `task ${task.id} is ${phase}, not ready`)
  }
  if (task.attempts.length >= policy.maxAttempts) {
    throw new RuntimeStateError('ATTEMPTS_EXHAUSTED', `task ${task.id} exhausted ${policy.maxAttempts} attempts`)
  }
  const attempt: RuntimeTaskAttempt = {
    id: input.ids.attemptId,
    number: task.attempts.length + 1,
    assignee: input.assignee,
    status: 'leased',
    leaseId: input.ids.leaseId,
    leasedAt: input.now,
    startDeadlineAt: input.now + policy.startAckTimeoutMs,
  }
  const next = replaceRuntimeTask(team, {
    ...task,
    assignee: input.assignee,
    attempts: [...task.attempts, attempt],
    nextAttemptAt: undefined,
    attention: undefined,
  })
  assertRuntimeTeam(next, policy)
  return next
}

/** Confirm that a leased member started work before its acknowledgement deadline. */
export function startRuntimeTaskAttempt(
  team: RuntimeTeamRecord,
  input: {
    taskId: string
    attemptId: string
    leaseId: string
    now: number
    policy?: RuntimePolicy
  },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  assertRuntimePolicy(policy)
  requireFiniteTimestamp(input.now, 'start time')
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status === 'running') return team
  if (attempt.status !== 'leased') {
    throw new RuntimeStateError('ATTEMPT_NOT_LEASED', `attempt ${attempt.id} is ${attempt.status}, not leased`)
  }
  if (input.now < attempt.leasedAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `start time for attempt ${attempt.id} precedes its lease`)
  }
  if (input.now > attempt.startDeadlineAt) {
    throw new RuntimeStateError('LEASE_EXPIRED', `lease for attempt ${attempt.id} expired before start acknowledgement`)
  }
  const next = replaceAttempt(team, task, {
    ...attempt,
    status: 'running',
    startedAt: input.now,
    runDeadlineAt: input.now + policy.maxAttemptRuntimeMs,
    lastProgressAt: input.now,
  })
  assertRuntimeTeam(next, policy)
  return next
}

/** Record reliable progress without extending the absolute runtime deadline. */
export function recordRuntimeTaskProgress(
  team: RuntimeTeamRecord,
  input: { taskId: string; attemptId: string; leaseId: string; now: number; policy?: RuntimePolicy },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'progress time')
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status !== 'running') {
    throw new RuntimeStateError('ATTEMPT_NOT_RUNNING', `attempt ${attempt.id} is ${attempt.status}, not running`)
  }
  if (attempt.runDeadlineAt !== undefined && input.now > attempt.runDeadlineAt) {
    throw new RuntimeStateError('ATTEMPT_DEADLINE_EXCEEDED', `attempt ${attempt.id} exceeded its runtime deadline`)
  }
  if (attempt.lastProgressAt !== undefined && input.now < attempt.lastProgressAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `progress time for attempt ${attempt.id} moved backward`)
  }
  const next = replaceAttempt(team, task, { ...attempt, lastProgressAt: input.now })
  assertRuntimeTeam(next, policy)
  return next
}

/** Atomically finish a task and release its member by terminalizing the attempt. */
export function completeRuntimeTaskAttempt(
  team: RuntimeTeamRecord,
  input: {
    taskId: string
    attemptId: string
    leaseId: string
    now: number
    result: RuntimeTaskResult
    policy?: RuntimePolicy
  },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'completion time')
  validateRuntimeTaskResult(input.result)
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status === 'succeeded' && task.outcome === 'completed') {
    if (task.result !== undefined && sameRuntimeTaskResult(task.result, input.result)) return team
    throw new RuntimeStateError('COMPLETION_CONFLICT', `task ${task.id} was already completed with a different result`)
  }
  if (task.outcome !== 'open') {
    throw new RuntimeStateError('TASK_TERMINAL', `task ${task.id} is already ${task.outcome}`)
  }
  if (attempt.status !== 'running' && attempt.status !== 'stopping') {
    throw new RuntimeStateError('ATTEMPT_NOT_RUNNING', `attempt ${attempt.id} is ${attempt.status}, not running`)
  }
  if (attempt.startedAt !== undefined && input.now < attempt.startedAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `completion time for attempt ${attempt.id} precedes its start`)
  }
  if (attempt.runDeadlineAt !== undefined && input.now > attempt.runDeadlineAt) {
    throw new RuntimeStateError('ATTEMPT_DEADLINE_EXCEEDED', `attempt ${attempt.id} exceeded its runtime deadline`)
  }
  const completedAttempt: RuntimeTaskAttempt = {
    ...attempt,
    status: 'succeeded',
    endedAt: input.now,
    pendingTerminalStatus: undefined,
  }
  const next = replaceRuntimeTask(team, {
    ...task,
    outcome: 'completed',
    attempts: replaceAttemptInList(task.attempts, completedAttempt),
    nextAttemptAt: undefined,
    attention: undefined,
    result: cloneRuntimeTaskResult(input.result),
  })
  assertRuntimeTeam(next, policy)
  return next
}

/** Finish a cooperative failure and either schedule retry, request attention, or fail the task. */
export function failRuntimeTaskAttempt(
  team: RuntimeTeamRecord,
  input: {
    taskId: string
    attemptId: string
    leaseId: string
    now: number
    failureKind: string
    failureMessage?: string
    disposition: 'retryable' | 'needs_attention' | 'final'
    safety?: RuntimeRetrySafety
    policy?: RuntimePolicy
  },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'failure time')
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status !== 'leased' && attempt.status !== 'running' && attempt.status !== 'stopping') {
    throw new RuntimeStateError('ATTEMPT_NOT_ACTIVE', `attempt ${attempt.id} is ${attempt.status}, not active`)
  }
  if (input.now < attempt.leasedAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `failure time for attempt ${attempt.id} precedes its lease`)
  }
  const failed: RuntimeTaskAttempt = {
    ...attempt,
    status: 'failed',
    endedAt: input.now,
    pendingTerminalStatus: undefined,
    failureKind: input.failureKind,
    failureMessage: input.failureMessage,
  }
  const nextTask = settleUnsuccessfulAttempt(
    { ...task, attempts: replaceAttemptInList(task.attempts, failed) },
    failed,
    input.now,
    input.disposition,
    input.safety ?? {},
    policy,
  )
  const next = replaceRuntimeTask(team, nextTask)
  assertRuntimeTeam(next, policy)
  return next
}

/** Request asynchronous interruption; the lease remains owned until stop confirmation. */
export function requestRuntimeTaskStop(
  team: RuntimeTeamRecord,
  input: {
    taskId: string
    attemptId: string
    leaseId: string
    now: number
    terminalStatus: 'timed_out' | 'interrupted'
    failureKind: string
    failureMessage?: string
    policy?: RuntimePolicy
  },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'stop request time')
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status === 'stopping') {
    if (attempt.pendingTerminalStatus === input.terminalStatus) return team
    throw new RuntimeStateError('STOP_CONFLICT', `attempt ${attempt.id} already has another stop outcome`)
  }
  if (attempt.status !== 'running') {
    throw new RuntimeStateError('ATTEMPT_NOT_RUNNING', `attempt ${attempt.id} is ${attempt.status}, not running`)
  }
  if (attempt.startedAt !== undefined && input.now < attempt.startedAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `stop request for attempt ${attempt.id} precedes its start`)
  }
  const next = replaceAttempt(team, task, {
    ...attempt,
    status: 'stopping',
    stopRequestedAt: input.now,
    pendingTerminalStatus: input.terminalStatus,
    failureKind: input.failureKind,
    failureMessage: input.failureMessage,
  })
  assertRuntimeTeam(next, policy)
  return next
}

/** Confirm an interrupted runtime stopped, then release the lease and apply retry policy. */
export function confirmRuntimeTaskStopped(
  team: RuntimeTeamRecord,
  input: {
    taskId: string
    attemptId: string
    leaseId: string
    now: number
    disposition?: 'retryable' | 'needs_attention' | 'final'
    safety?: RuntimeRetrySafety
    policy?: RuntimePolicy
  },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'stop confirmation time')
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status !== 'stopping' || attempt.pendingTerminalStatus === undefined) {
    throw new RuntimeStateError('ATTEMPT_NOT_STOPPING', `attempt ${attempt.id} is not awaiting stop confirmation`)
  }
  if (attempt.stopRequestedAt !== undefined && input.now < attempt.stopRequestedAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `stop confirmation for attempt ${attempt.id} precedes its request`)
  }
  const terminalStatus = attempt.pendingTerminalStatus
  const stopped: RuntimeTaskAttempt = {
    ...attempt,
    status: terminalStatus,
    endedAt: input.now,
    pendingTerminalStatus: undefined,
  }
  const nextTask = settleUnsuccessfulAttempt(
    { ...task, attempts: replaceAttemptInList(task.attempts, stopped) },
    stopped,
    input.now,
    input.disposition ?? 'retryable',
    input.safety ?? {},
    policy,
  )
  const next = replaceRuntimeTask(team, nextTask)
  assertRuntimeTeam(next, policy)
  return next
}

/** Expire a lease that was never acknowledged; no task instructions should have run yet. */
export function expireRuntimeStartLease(
  team: RuntimeTeamRecord,
  input: { taskId: string; attemptId: string; leaseId: string; now: number; policy?: RuntimePolicy },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'lease expiry time')
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status !== 'leased') {
    throw new RuntimeStateError('ATTEMPT_NOT_LEASED', `attempt ${attempt.id} is ${attempt.status}, not leased`)
  }
  if (input.now <= attempt.startDeadlineAt) {
    throw new RuntimeStateError('LEASE_NOT_EXPIRED', `lease for attempt ${attempt.id} has not expired`)
  }
  const abandoned: RuntimeTaskAttempt = {
    ...attempt,
    status: 'abandoned',
    endedAt: input.now,
    failureKind: 'start_ack_timeout',
  }
  // The two-phase dispatch protocol withholds task instructions until start
  // acknowledgement, so a start-timeout retry is side-effect safe in every mode.
  const nextTask = settleUnsuccessfulAttempt(
    { ...task, attempts: replaceAttemptInList(task.attempts, abandoned) },
    abandoned,
    input.now,
    'retryable',
    { workspaceIsolated: true, idempotentExternalOperation: true },
    policy,
  )
  const next = replaceRuntimeTask(team, nextTask)
  assertRuntimeTeam(next, policy)
  return next
}

/**
 * Settle an active attempt whose runtime ended or became unrecoverable without
 * submitting a terminal task result.
 */
export function abandonRuntimeTaskAttempt(
  team: RuntimeTeamRecord,
  input: {
    taskId: string
    attemptId: string
    leaseId: string
    now: number
    failureKind: string
    failureMessage?: string
    disposition?: 'retryable' | 'needs_attention' | 'final'
    safety?: RuntimeRetrySafety
    policy?: RuntimePolicy
  },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'abandonment time')
  const task = requireRuntimeTask(team, input.taskId)
  const attempt = requireRuntimeAttempt(task, input.attemptId, input.leaseId)
  if (attempt.status !== 'leased' && attempt.status !== 'running') {
    throw new RuntimeStateError('ATTEMPT_NOT_ABANDONABLE', `attempt ${attempt.id} is ${attempt.status}, not abandonable`)
  }
  if (input.now < attempt.leasedAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `abandonment time for attempt ${attempt.id} precedes its lease`)
  }
  const abandoned: RuntimeTaskAttempt = {
    ...attempt,
    status: 'abandoned',
    endedAt: input.now,
    pendingTerminalStatus: undefined,
    failureKind: input.failureKind,
    failureMessage: input.failureMessage,
  }
  const nextTask = settleUnsuccessfulAttempt(
    { ...task, attempts: replaceAttemptInList(task.attempts, abandoned) },
    abandoned,
    input.now,
    input.disposition ?? 'retryable',
    input.safety ?? {},
    policy,
  )
  const next = replaceRuntimeTask(team, nextTask)
  assertRuntimeTeam(next, policy)
  return next
}

/** Captain-authorized release of a task waiting for attention back into ready state. */
export function authorizeRuntimeTaskRetry(
  team: RuntimeTeamRecord,
  input: { taskId: string; now: number; assignee?: string; policy?: RuntimePolicy },
): RuntimeTeamRecord {
  const policy = input.policy ?? DEFAULT_RUNTIME_POLICY
  requireFiniteTimestamp(input.now, 'retry authorization time')
  const task = requireRuntimeTask(team, input.taskId)
  if (task.outcome !== 'open' || task.attention === undefined) {
    throw new RuntimeStateError('TASK_NOT_WAITING_FOR_ATTENTION', `task ${task.id} does not need retry authorization`)
  }
  if (input.now < task.attention.createdAt) {
    throw new RuntimeStateError('TIME_MOVED_BACKWARD', `retry authorization for task ${task.id} precedes its attention event`)
  }
  if (task.attempts.length >= policy.maxAttempts) {
    throw new RuntimeStateError('ATTEMPTS_EXHAUSTED', `task ${task.id} exhausted ${policy.maxAttempts} attempts`)
  }
  if (input.assignee !== undefined) {
    const member = team.members.find((candidate) => candidate.name === input.assignee)
    if (member === undefined || member.status !== 'active') {
      throw new RuntimeStateError('MEMBER_NOT_ACTIVE', `member "${input.assignee}" is not active`)
    }
  }
  const next = replaceRuntimeTask(team, {
    ...task,
    ...input.assignee !== undefined ? { assignee: input.assignee } : {},
    attention: undefined,
    nextAttemptAt: input.now,
  })
  assertRuntimeTeam(next, policy)
  return next
}

/** Return invariant violations without mutating or throwing on the first one. */
export function runtimeTeamInvariantErrors(
  team: RuntimeTeamRecord,
  policy: RuntimePolicy = DEFAULT_RUNTIME_POLICY,
): string[] {
  const errors: string[] = []
  try {
    assertRuntimePolicy(policy)
  } catch (error: unknown) {
    return [error instanceof Error ? error.message : String(error)]
  }
  if (team.schemaVersion !== 2) errors.push('runtime schemaVersion must be 2')
  const memberNames = new Set<string>()
  for (const member of team.members) {
    if (member.name.trim() === '') errors.push('member name must not be empty')
    if (memberNames.has(member.name)) errors.push(`duplicate member name ${member.name}`)
    memberNames.add(member.name)
  }
  const taskIds = new Set<string>()
  const attemptIds = new Set<string>()
  const leaseIds = new Set<string>()
  const activeByMember = new Map<string, number>()
  for (const task of team.tasks) {
    if (task.id.trim() === '') errors.push('task id must not be empty')
    if (taskIds.has(task.id)) errors.push(`duplicate task id ${task.id}`)
    taskIds.add(task.id)
    if (task.attempts.length > policy.maxAttempts) {
      errors.push(`task ${task.id} exceeds max attempts`)
    }
    const active = task.attempts.filter(isActiveRuntimeAttempt)
    if (active.length > 1) errors.push(`task ${task.id} has multiple active attempts`)
    if (task.outcome !== 'open' && active.length > 0) errors.push(`terminal task ${task.id} has an active attempt`)
    if (task.outcome === 'completed') {
      if (task.result === undefined || task.result.summary.trim() === '') {
        errors.push(`completed task ${task.id} has no result summary`)
      }
      if (!task.attempts.some((attempt) => attempt.status === 'succeeded')) {
        errors.push(`completed task ${task.id} has no succeeded attempt`)
      }
    }
    if (task.outcome !== 'completed' && task.result !== undefined) {
      errors.push(`non-completed task ${task.id} has a result`)
    }
    if (task.attention !== undefined && (active.length > 0 || task.outcome !== 'open')) {
      errors.push(`task ${task.id} has invalid attention state`)
    }
    if (task.nextAttemptAt !== undefined && task.attention !== undefined) {
      errors.push(`task ${task.id} has both retry time and attention`)
    }
    if (task.nextAttemptAt !== undefined && !Number.isFinite(task.nextAttemptAt)) {
      errors.push(`task ${task.id} has invalid nextAttemptAt`)
    }
    if (task.attention !== undefined) {
      if (!Number.isFinite(task.attention.createdAt)) errors.push(`task ${task.id} has invalid attention time`)
      if (!task.attempts.some((attempt) => attempt.id === task.attention?.attemptId)) {
        errors.push(`task ${task.id} attention references missing attempt ${task.attention.attemptId}`)
      }
    }
    for (const [index, attempt] of task.attempts.entries()) {
      if (attempt.id.trim() === '') errors.push(`task ${task.id} has an empty attempt id`)
      if (attempt.leaseId.trim() === '') errors.push(`attempt ${attempt.id} has an empty lease id`)
      if (attempt.number !== index + 1) errors.push(`task ${task.id} has non-sequential attempt numbers`)
      if (attemptIds.has(attempt.id)) errors.push(`duplicate attempt id ${attempt.id}`)
      if (leaseIds.has(attempt.leaseId)) errors.push(`duplicate lease id ${attempt.leaseId}`)
      attemptIds.add(attempt.id)
      leaseIds.add(attempt.leaseId)
      const member = team.members.find((candidate) => candidate.name === attempt.assignee)
      if (isActiveRuntimeAttempt(attempt)) {
        if (member === undefined) errors.push(`active attempt ${attempt.id} references missing member ${attempt.assignee}`)
        if (member?.status !== 'active') errors.push(`attempt ${attempt.id} belongs to inactive member ${attempt.assignee}`)
        activeByMember.set(attempt.assignee, (activeByMember.get(attempt.assignee) ?? 0) + 1)
      }
      if (attempt.status === 'leased' && attempt.startedAt !== undefined) {
        errors.push(`leased attempt ${attempt.id} already has startedAt`)
      }
      for (const [name, value] of [
        ['leasedAt', attempt.leasedAt],
        ['startDeadlineAt', attempt.startDeadlineAt],
        ['startedAt', attempt.startedAt],
        ['runDeadlineAt', attempt.runDeadlineAt],
        ['lastProgressAt', attempt.lastProgressAt],
        ['stopRequestedAt', attempt.stopRequestedAt],
        ['endedAt', attempt.endedAt],
      ] as const) {
        if (value !== undefined && !Number.isFinite(value)) {
          errors.push(`attempt ${attempt.id} has invalid ${name}`)
        }
      }
      if ((attempt.status === 'running' || attempt.status === 'stopping')
        && (attempt.startedAt === undefined || attempt.runDeadlineAt === undefined)) {
        errors.push(`${attempt.status} attempt ${attempt.id} lacks runtime timestamps`)
      }
      if (attempt.startDeadlineAt < attempt.leasedAt) {
        errors.push(`attempt ${attempt.id} has a start deadline before its lease`)
      }
      if (attempt.startedAt !== undefined && attempt.startedAt < attempt.leasedAt) {
        errors.push(`attempt ${attempt.id} starts before its lease`)
      }
      if (attempt.startedAt !== undefined && attempt.startedAt > attempt.startDeadlineAt) {
        errors.push(`attempt ${attempt.id} starts after its acknowledgement deadline`)
      }
      if (attempt.runDeadlineAt !== undefined
        && (attempt.startedAt === undefined || attempt.runDeadlineAt < attempt.startedAt)) {
        errors.push(`attempt ${attempt.id} has an invalid runtime deadline`)
      }
      if (attempt.lastProgressAt !== undefined
        && (attempt.startedAt === undefined || attempt.lastProgressAt < attempt.startedAt)) {
        errors.push(`attempt ${attempt.id} has progress before its start`)
      }
      if (attempt.stopRequestedAt !== undefined
        && (attempt.startedAt === undefined || attempt.stopRequestedAt < attempt.startedAt)) {
        errors.push(`attempt ${attempt.id} has a stop request before its start`)
      }
      if (attempt.endedAt !== undefined && attempt.endedAt < attempt.leasedAt) {
        errors.push(`attempt ${attempt.id} ends before its lease`)
      }
      if (attempt.status === 'stopping'
        && (attempt.stopRequestedAt === undefined || attempt.pendingTerminalStatus === undefined)) {
        errors.push(`stopping attempt ${attempt.id} lacks stop intent`)
      }
      if (attempt.status !== 'stopping' && attempt.pendingTerminalStatus !== undefined) {
        errors.push(`non-stopping attempt ${attempt.id} has a pending terminal status`)
      }
      if (isActiveRuntimeAttempt(attempt) && attempt.endedAt !== undefined) {
        errors.push(`active attempt ${attempt.id} already has endedAt`)
      }
      if (TERMINAL_ATTEMPT_STATUSES.includes(attempt.status) && attempt.endedAt === undefined) {
        errors.push(`terminal attempt ${attempt.id} lacks endedAt`)
      }
      if (attempt.status === 'succeeded' && task.outcome !== 'completed') {
        errors.push(`succeeded attempt ${attempt.id} belongs to non-completed task ${task.id}`)
      }
    }
  }
  for (const [member, count] of activeByMember) {
    if (count > 1) errors.push(`member ${member} has multiple active attempts`)
  }
  for (const task of team.tasks) {
    for (const dependency of task.dependencies) {
      if (!taskIds.has(dependency)) errors.push(`task ${task.id} references missing dependency ${dependency}`)
      if (dependency === task.id) errors.push(`task ${task.id} depends on itself`)
    }
  }
  errors.push(...dependencyCycleErrors(team.tasks))
  return errors
}

/** Throw when a team violates a runtime-control invariant. */
export function assertRuntimeTeam(
  team: RuntimeTeamRecord,
  policy: RuntimePolicy = DEFAULT_RUNTIME_POLICY,
): void {
  const errors = runtimeTeamInvariantErrors(team, policy)
  if (errors.length > 0) throw new RuntimeStateError('INVALID_RUNTIME_STATE', errors.join('; '))
}

function settleUnsuccessfulAttempt(
  task: RuntimeTaskRecord,
  attempt: RuntimeTaskAttempt,
  now: number,
  disposition: 'retryable' | 'needs_attention' | 'final',
  safety: RuntimeRetrySafety,
  policy: RuntimePolicy,
): RuntimeTaskRecord {
  const exhausted = task.attempts.length >= policy.maxAttempts
  if (disposition === 'final' || exhausted) {
    return {
      ...task,
      outcome: 'failed',
      nextAttemptAt: undefined,
      attention: undefined,
      result: undefined,
    }
  }
  if (disposition === 'retryable' && canAutoRetry(task.executionMode, safety)) {
    return {
      ...task,
      outcome: 'open',
      nextAttemptAt: now + retryDelayAfter(attempt.number, policy),
      attention: undefined,
      result: undefined,
    }
  }
  return {
    ...task,
    outcome: 'open',
    nextAttemptAt: undefined,
    attention: {
      reason: disposition === 'needs_attention' ? attempt.failureKind ?? 'needs_attention' : 'unsafe_automatic_retry',
      attemptId: attempt.id,
      createdAt: now,
    },
    result: undefined,
  }
}

function canAutoRetry(mode: TaskExecutionMode, safety: RuntimeRetrySafety): boolean {
  if (mode === 'read_only') return true
  if (mode === 'workspace_write') return safety.workspaceIsolated === true
  return safety.idempotentExternalOperation === true
}

function retryDelayAfter(attemptNumber: number, policy: RuntimePolicy): number {
  const delay = policy.retryDelaysMs[attemptNumber - 1]
  if (delay === undefined) {
    throw new RuntimeStateError('RETRY_DELAY_MISSING', `no retry delay after attempt ${attemptNumber}`)
  }
  return delay
}

function requireRuntimeTask(team: RuntimeTeamRecord, taskId: string): RuntimeTaskRecord {
  const task = team.tasks.find((candidate) => candidate.id === taskId)
  if (task === undefined) throw new RuntimeStateError('TASK_NOT_FOUND', `runtime task ${taskId} does not exist`)
  return task
}

function requireRuntimeAttempt(
  task: RuntimeTaskRecord,
  attemptId: string,
  leaseId: string,
): RuntimeTaskAttempt {
  const attempt = task.attempts.find((candidate) => candidate.id === attemptId)
  if (attempt === undefined) {
    throw new RuntimeStateError('ATTEMPT_NOT_FOUND', `attempt ${attemptId} does not exist on task ${task.id}`)
  }
  if (attempt.leaseId !== leaseId) {
    throw new RuntimeStateError('STALE_LEASE', `lease does not own attempt ${attempt.id}`)
  }
  return attempt
}

function replaceRuntimeTask(team: RuntimeTeamRecord, replacement: RuntimeTaskRecord): RuntimeTeamRecord {
  return {
    ...team,
    tasks: team.tasks.map((task) => task.id === replacement.id ? replacement : task),
  }
}

function replaceAttempt(
  team: RuntimeTeamRecord,
  task: RuntimeTaskRecord,
  replacement: RuntimeTaskAttempt,
): RuntimeTeamRecord {
  return replaceRuntimeTask(team, {
    ...task,
    attempts: replaceAttemptInList(task.attempts, replacement),
  })
}

function replaceAttemptInList(
  attempts: readonly RuntimeTaskAttempt[],
  replacement: RuntimeTaskAttempt,
): RuntimeTaskAttempt[] {
  return attempts.map((attempt) => attempt.id === replacement.id ? replacement : attempt)
}

function validateRuntimeTaskResult(result: RuntimeTaskResult): void {
  if (typeof result.summary !== 'string' || result.summary.trim() === '') {
    throw new RuntimeStateError('RESULT_SUMMARY_REQUIRED', 'completed task result needs a non-empty summary')
  }
  for (const [name, values] of [
    ['artifacts', result.artifacts],
    ['checks', result.checks],
    ['unresolved', result.unresolved],
  ] as const) {
    if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) {
      throw new RuntimeStateError('INVALID_TASK_RESULT', `task result ${name} must be a string array`)
    }
  }
}

function cloneRuntimeTaskResult(result: RuntimeTaskResult): RuntimeTaskResult {
  return {
    summary: result.summary,
    artifacts: [...result.artifacts],
    checks: [...result.checks],
    unresolved: [...result.unresolved],
  }
}

function sameRuntimeTaskResult(left: RuntimeTaskResult, right: RuntimeTaskResult): boolean {
  return left.summary === right.summary
    && sameStrings(left.artifacts, right.artifacts)
    && sameStrings(left.checks, right.checks)
    && sameStrings(left.unresolved, right.unresolved)
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function dependencyCycleErrors(tasks: readonly RuntimeTaskRecord[]): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const reported = new Set<string>()
  const errors: string[] = []

  const visit = (taskId: string, path: readonly string[]): void => {
    if (visiting.has(taskId)) {
      const start = path.indexOf(taskId)
      const cycle = [...path.slice(start), taskId]
      const key = [...new Set(cycle)].sort().join('\u0000')
      if (!reported.has(key)) {
        errors.push(`dependency cycle ${cycle.join(' -> ')}`)
        reported.add(key)
      }
      return
    }
    if (visited.has(taskId)) return
    const task = byId.get(taskId)
    if (task === undefined) return
    visiting.add(taskId)
    for (const dependency of task.dependencies) visit(dependency, [...path, taskId])
    visiting.delete(taskId)
    visited.add(taskId)
  }

  for (const task of tasks) visit(task.id, [])
  return errors
}

function requireNonEmpty(value: string, label: string): void {
  if (value.trim() === '') throw new RuntimeStateError('EMPTY_ID', `${label} must not be empty`)
}

function requireFiniteTimestamp(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new RuntimeStateError('INVALID_TIMESTAMP', `${label} must be finite`)
  }
}

function assertRuntimePolicy(policy: RuntimePolicy): void {
  const positiveIntegers = [
    ['monitorIntervalMs', policy.monitorIntervalMs],
    ['startAckTimeoutMs', policy.startAckTimeoutMs],
    ['maxAttemptRuntimeMs', policy.maxAttemptRuntimeMs],
    ['completionGraceMs', policy.completionGraceMs],
    ['maxAttempts', policy.maxAttempts],
    ['stallTimeoutMs', policy.stallTimeoutMs],
  ] as const
  for (const [name, value] of positiveIntegers) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RuntimeStateError('INVALID_RUNTIME_POLICY', `${name} must be a positive safe integer`)
    }
  }
  if (policy.retryDelaysMs.length < policy.maxAttempts - 1
    || policy.retryDelaysMs.some((delay) => !Number.isSafeInteger(delay) || delay < 0)) {
    throw new RuntimeStateError(
      'INVALID_RUNTIME_POLICY',
      `retryDelaysMs must contain at least ${policy.maxAttempts - 1} non-negative safe integers`,
    )
  }
  if (policy.maxTokensPerAttempt !== undefined
    && (!Number.isSafeInteger(policy.maxTokensPerAttempt) || policy.maxTokensPerAttempt <= 0)) {
    throw new RuntimeStateError('INVALID_RUNTIME_POLICY', 'maxTokensPerAttempt must be a positive safe integer')
  }
}
