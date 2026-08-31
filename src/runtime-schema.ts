/**
 * Durable JSON boundary and deterministic legacy migration for runtime control.
 * @module dsh-agent-loop/runtime-schema
 */

import {
  assertRuntimeTeam,
  RuntimeStateError,
  type RuntimeAttemptStatus,
  type RuntimeMemberRecord,
  type RuntimeTaskAttempt,
  type RuntimeTaskOutcome,
  type RuntimeTaskRecord,
  type RuntimeTaskResult,
  type RuntimeTeamRecord,
  type TaskExecutionMode,
} from './runtime-state.ts'

/** Minimal shape consumed from the project's legacy team state. */
export interface LegacyRuntimeTeam {
  members: Array<{
    name: string
    status: 'idle' | 'working' | 'removed'
  }>
  tasks: LegacyRuntimeTask[]
}

/** Minimal legacy task fields required for a safe v1 -> v2 projection. */
export interface LegacyRuntimeTask {
  id: string
  status: 'pending' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  assignee?: string
  dependencies: string[]
  output?: string
  createdAt: number
  updatedAt: number
}

export interface LegacyRuntimeMigrationOptions {
  now: number
  executionMode?: (task: LegacyRuntimeTask) => TaskExecutionMode
}

/**
 * Parse a v2 runtime document from untrusted JSON and enforce its invariants.
 * The returned value is safe to pass to pure transitions.
 */
export function parseRuntimeTeamRecord(value: unknown): RuntimeTeamRecord {
  if (!isRuntimeTeamRecord(value)) {
    throw new RuntimeStateError('INVALID_RUNTIME_DOCUMENT', 'runtime document does not match schema version 2')
  }
  assertRuntimeTeam(value)
  return value
}

/**
 * Deterministically project legacy task/member state into the v2 model.
 *
 * Legacy claimed/running records cannot prove that a subagent still owns the
 * work after a restart. They therefore become abandoned history plus
 * `needs_attention`; a captain or recovery adapter must explicitly reconcile
 * them before another attempt can run. Repeating the migration yields the
 * same ids and timestamps.
 */
export function migrateLegacyRuntimeTeam(
  legacy: LegacyRuntimeTeam,
  options: LegacyRuntimeMigrationOptions,
): RuntimeTeamRecord {
  if (!Number.isFinite(options.now)) {
    throw new RuntimeStateError('INVALID_TIMESTAMP', 'legacy migration time must be finite')
  }
  const members: RuntimeMemberRecord[] = legacy.members.map((member) => ({
    name: member.name,
    status: member.status === 'removed' ? 'removed' : 'active',
  }))
  const tasks = legacy.tasks.map((task) => migrateLegacyRuntimeTask(task, options))
  const runtime: RuntimeTeamRecord = { schemaVersion: 2, members, tasks }
  assertRuntimeTeam(runtime)
  return runtime
}

function migrateLegacyRuntimeTask(
  legacy: LegacyRuntimeTask,
  options: LegacyRuntimeMigrationOptions,
): RuntimeTaskRecord {
  const executionMode = options.executionMode?.(legacy) ?? 'workspace_write'
  const base: RuntimeTaskRecord = {
    id: legacy.id,
    dependencies: [...legacy.dependencies],
    outcome: legacyOutcome(legacy.status),
    executionMode,
    assignee: legacy.assignee,
    attempts: [],
  }

  if (legacy.status === 'pending' || legacy.status === 'cancelled') return base

  const leasedAt = Math.min(legacy.createdAt, legacy.updatedAt)
  const historicalEnd = Math.max(legacy.createdAt, legacy.updatedAt)
  const assignee = legacy.assignee ?? 'legacy-unknown'
  const common: RuntimeTaskAttempt = {
    id: `legacy:${legacy.id}:attempt:1`,
    number: 1,
    assignee,
    status: 'abandoned',
    leaseId: `legacy:${legacy.id}:lease:1`,
    leasedAt,
    startDeadlineAt: leasedAt,
  }

  if (legacy.status === 'claimed' || legacy.status === 'in_progress') {
    const endedAt = Math.max(historicalEnd, options.now)
    const abandoned: RuntimeTaskAttempt = {
      ...common,
      ...legacy.status === 'in_progress'
        ? { startedAt: leasedAt, runDeadlineAt: endedAt, lastProgressAt: historicalEnd }
        : {},
      status: 'abandoned',
      endedAt,
      failureKind: 'legacy_reconciliation_required',
      failureMessage: 'Legacy active state cannot prove that its runtime still owns the task.',
    }
    return {
      ...base,
      outcome: 'open',
      attempts: [abandoned],
      attention: {
        reason: 'legacy_reconciliation_required',
        attemptId: abandoned.id,
        createdAt: endedAt,
      },
    }
  }

  const terminal: RuntimeTaskAttempt = {
    ...common,
    status: legacy.status === 'completed' ? 'succeeded' : 'failed',
    startedAt: leasedAt,
    runDeadlineAt: historicalEnd,
    lastProgressAt: historicalEnd,
    endedAt: historicalEnd,
    ...legacy.status === 'failed'
      ? { failureKind: 'legacy_failed', failureMessage: legacy.output }
      : {},
  }
  if (legacy.status === 'completed') {
    return {
      ...base,
      outcome: 'completed',
      attempts: [terminal],
      result: legacyResult(legacy.output),
    }
  }
  return { ...base, outcome: 'failed', attempts: [terminal] }
}

function legacyOutcome(status: LegacyRuntimeTask['status']): RuntimeTaskOutcome {
  if (status === 'completed') return 'completed'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'open'
}

function legacyResult(output: string | undefined): RuntimeTaskResult {
  return {
    summary: output?.trim() || 'Legacy task completed without a recorded output.',
    artifacts: [],
    checks: [],
    unresolved: output?.trim() ? [] : ['Legacy state did not contain a task output.'],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNumber(value)
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

const OUTCOMES: readonly RuntimeTaskOutcome[] = ['open', 'completed', 'failed', 'cancelled']
const MODES: readonly TaskExecutionMode[] = ['read_only', 'workspace_write', 'external_side_effect']
const ATTEMPT_STATUSES: readonly RuntimeAttemptStatus[] = [
  'leased', 'running', 'stopping', 'succeeded', 'failed', 'timed_out', 'interrupted', 'abandoned',
]

function isRuntimeMember(value: unknown): value is RuntimeMemberRecord {
  return isRecord(value)
    && typeof value['name'] === 'string'
    && (value['status'] === 'active' || value['status'] === 'removed')
}

function isRuntimeResult(value: unknown): value is RuntimeTaskResult {
  return isRecord(value)
    && typeof value['summary'] === 'string'
    && isStringArray(value['artifacts'])
    && isStringArray(value['checks'])
    && isStringArray(value['unresolved'])
}

function isRuntimeAttempt(value: unknown): value is RuntimeTaskAttempt {
  if (!isRecord(value)) return false
  return typeof value['id'] === 'string'
    && Number.isSafeInteger(value['number'])
    && typeof value['assignee'] === 'string'
    && ATTEMPT_STATUSES.includes(value['status'] as RuntimeAttemptStatus)
    && typeof value['leaseId'] === 'string'
    && isFiniteNumber(value['leasedAt'])
    && isFiniteNumber(value['startDeadlineAt'])
    && isOptionalFiniteNumber(value['startedAt'])
    && isOptionalFiniteNumber(value['runDeadlineAt'])
    && isOptionalFiniteNumber(value['lastProgressAt'])
    && isOptionalFiniteNumber(value['stopRequestedAt'])
    && (value['pendingTerminalStatus'] === undefined
      || value['pendingTerminalStatus'] === 'timed_out'
      || value['pendingTerminalStatus'] === 'interrupted')
    && isOptionalFiniteNumber(value['endedAt'])
    && isOptionalString(value['failureKind'])
    && isOptionalString(value['failureMessage'])
}

function isRuntimeTask(value: unknown): value is RuntimeTaskRecord {
  if (!isRecord(value)) return false
  const attention = value['attention']
  const validAttention = attention === undefined || (isRecord(attention)
    && typeof attention['reason'] === 'string'
    && typeof attention['attemptId'] === 'string'
    && isFiniteNumber(attention['createdAt']))
  return typeof value['id'] === 'string'
    && isStringArray(value['dependencies'])
    && OUTCOMES.includes(value['outcome'] as RuntimeTaskOutcome)
    && MODES.includes(value['executionMode'] as TaskExecutionMode)
    && isOptionalString(value['assignee'])
    && Array.isArray(value['attempts'])
    && value['attempts'].every(isRuntimeAttempt)
    && isOptionalFiniteNumber(value['nextAttemptAt'])
    && validAttention
    && (value['result'] === undefined || isRuntimeResult(value['result']))
}

function isRuntimeTeamRecord(value: unknown): value is RuntimeTeamRecord {
  return isRecord(value)
    && value['schemaVersion'] === 2
    && Array.isArray(value['members'])
    && value['members'].every(isRuntimeMember)
    && Array.isArray(value['tasks'])
    && value['tasks'].every(isRuntimeTask)
}
