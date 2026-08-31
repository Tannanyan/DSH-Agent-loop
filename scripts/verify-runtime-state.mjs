#!/usr/bin/env node
/** Offline verification for the pure runtime-control state machine. */

import assert from 'node:assert/strict'
import {
  acquireRuntimeTaskLease,
  authorizeRuntimeTaskRetry,
  completeRuntimeTaskAttempt,
  confirmRuntimeTaskStopped,
  DEFAULT_RUNTIME_POLICY,
  expireRuntimeStartLease,
  failRuntimeTaskAttempt,
  readyRuntimeTaskIds,
  recordRuntimeTaskProgress,
  requestRuntimeTaskStop,
  runtimeMemberActivity,
  runtimeTaskPhase,
  runtimeTeamInvariantErrors,
  startRuntimeTaskAttempt,
} from '../lib/runtime-state.js'
import { migrateLegacyRuntimeTeam, parseRuntimeTeamRecord } from '../lib/runtime-schema.js'
import { reconcileRuntimeMonitor } from '../lib/runtime-monitor.js'

let checks = 0

function check(label, fn) {
  try {
    fn()
    checks += 1
    console.log(`  ok ${label}`)
  } catch (error) {
    console.error(`  not ok ${label}`)
    throw error
  }
}

function task(id, dependencies = [], executionMode = 'read_only') {
  return { id, dependencies, outcome: 'open', executionMode, attempts: [] }
}

function team(tasks, members = ['alice', 'bob']) {
  return {
    schemaVersion: 2,
    members: members.map((name) => ({ name, status: 'active' })),
    tasks,
  }
}

function lease(state, taskId, assignee, now, number) {
  return acquireRuntimeTaskLease(state, {
    taskId,
    assignee,
    now,
    ids: { attemptId: `attempt-${number}`, leaseId: `lease-${number}` },
  })
}

function start(state, taskId, number, now) {
  return startRuntimeTaskAttempt(state, {
    taskId,
    attemptId: `attempt-${number}`,
    leaseId: `lease-${number}`,
    now,
  })
}

function expectCode(code, fn) {
  assert.throws(fn, (error) => error?.code === code)
}

const result = {
  summary: 'implemented and verified',
  artifacts: ['src/runtime-state.ts'],
  checks: ['runtime state tests'],
  unresolved: [],
}

console.log('dsh-agent-loop runtime-state verification')

check('dependency phases derive blocked and ready without persisted phase', () => {
  const state = team([task('upstream'), task('downstream', ['upstream']), task('parallel')])
  assert.deepEqual(readyRuntimeTaskIds(state, 1_000), ['upstream', 'parallel'])
  assert.equal(runtimeTaskPhase(state.tasks[1], state.tasks, 1_000), 'blocked')
})

check('a lease is exclusive by task and by member', () => {
  const initial = team([task('t1'), task('t2')])
  const state = lease(initial, 't1', 'alice', 1_000, 1)
  assert.equal(runtimeTaskPhase(state.tasks[0], state.tasks, 1_000), 'leased')
  assert.equal(runtimeMemberActivity(state, 'alice'), 'working')
  expectCode('TASK_NOT_READY', () => lease(state, 't1', 'bob', 1_001, 2))
  expectCode('MEMBER_BUSY', () => lease(state, 't2', 'alice', 1_001, 2))
  assert.equal(initial.tasks[0].attempts.length, 0, 'transition mutated its input')
})

check('only the current lease can start an attempt', () => {
  const state = lease(team([task('t1')]), 't1', 'alice', 1_000, 1)
  expectCode('STALE_LEASE', () => startRuntimeTaskAttempt(state, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'old-lease', now: 1_001,
  }))
  const running = start(state, 't1', 1, 1_001)
  assert.equal(runtimeTaskPhase(running.tasks[0], running.tasks, 1_001), 'running')
  assert.equal(running.tasks[0].attempts[0].runDeadlineAt, 601_001)
})

check('hard runtime deadlines reject late progress and completion', () => {
  const running = start(lease(team([task('t1')]), 't1', 'alice', 1_000, 1), 't1', 1, 1_001)
  const afterProgress = recordRuntimeTaskProgress(running, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_000,
  })
  expectCode('ATTEMPT_DEADLINE_EXCEEDED', () => recordRuntimeTaskProgress(afterProgress, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 601_002,
  }))
  expectCode('ATTEMPT_DEADLINE_EXCEEDED', () => completeRuntimeTaskAttempt(afterProgress, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 601_002, result,
  }))
})

check('completion is atomic, releases the member, and unblocks dependents', () => {
  const running = start(
    lease(team([task('upstream'), task('downstream', ['upstream'])]), 'upstream', 'alice', 1_000, 1),
    'upstream',
    1,
    1_001,
  )
  const completed = completeRuntimeTaskAttempt(running, {
    taskId: 'upstream', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_000, result,
  })
  assert.equal(completed.tasks[0].outcome, 'completed')
  assert.equal(completed.tasks[0].attempts[0].status, 'succeeded')
  assert.equal(runtimeMemberActivity(completed, 'alice'), 'idle')
  assert.deepEqual(readyRuntimeTaskIds(completed, 2_000), ['downstream'])
  assert.equal(completeRuntimeTaskAttempt(completed, {
    taskId: 'upstream', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_001, result,
  }), completed, 'same completion should be idempotent')
  expectCode('COMPLETION_CONFLICT', () => completeRuntimeTaskAttempt(completed, {
    taskId: 'upstream',
    attemptId: 'attempt-1',
    leaseId: 'lease-1',
    now: 2_001,
    result: { ...result, summary: 'conflicting result' },
  }))
})

check('asynchronous interrupt retains ownership until stop confirmation', () => {
  const running = start(lease(team([task('t1')]), 't1', 'alice', 1_000, 1), 't1', 1, 1_001)
  const stopping = requestRuntimeTaskStop(running, {
    taskId: 't1',
    attemptId: 'attempt-1',
    leaseId: 'lease-1',
    now: 2_000,
    terminalStatus: 'timed_out',
    failureKind: 'runtime_timeout',
  })
  assert.equal(runtimeTaskPhase(stopping.tasks[0], stopping.tasks, 2_000), 'stopping')
  assert.equal(runtimeMemberActivity(stopping, 'alice'), 'stopping')
  const stopped = confirmRuntimeTaskStopped(stopping, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_001,
  })
  assert.equal(stopped.tasks[0].attempts[0].status, 'timed_out')
  assert.equal(stopped.tasks[0].nextAttemptAt, 4_001)
  assert.equal(runtimeMemberActivity(stopped, 'alice'), 'idle')
})

check('three total attempts use two delays and never create a fourth', () => {
  let state = team([task('t1')])
  state = start(lease(state, 't1', 'alice', 1_000, 1), 't1', 1, 1_001)
  state = failRuntimeTaskAttempt(state, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_000,
    failureKind: 'temporary', disposition: 'retryable',
  })
  assert.equal(state.tasks[0].nextAttemptAt, 4_000)
  assert.equal(runtimeTaskPhase(state.tasks[0], state.tasks, 3_999), 'retry_wait')
  state = start(lease(state, 't1', 'bob', 4_000, 2), 't1', 2, 4_001)
  state = failRuntimeTaskAttempt(state, {
    taskId: 't1', attemptId: 'attempt-2', leaseId: 'lease-2', now: 5_000,
    failureKind: 'temporary', disposition: 'retryable',
  })
  assert.equal(state.tasks[0].nextAttemptAt, 13_000)
  state = start(lease(state, 't1', 'alice', 13_000, 3), 't1', 3, 13_001)
  state = failRuntimeTaskAttempt(state, {
    taskId: 't1', attemptId: 'attempt-3', leaseId: 'lease-3', now: 14_000,
    failureKind: 'temporary', disposition: 'retryable',
  })
  assert.equal(state.tasks[0].outcome, 'failed')
  assert.equal(state.tasks[0].attempts.length, 3)
  expectCode('TASK_NOT_READY', () => lease(state, 't1', 'bob', 14_001, 4))
})

check('an unacknowledged two-phase lease is abandoned and safely retried', () => {
  const leased = lease(team([task('t1', [], 'external_side_effect')]), 't1', 'alice', 1_000, 1)
  expectCode('LEASE_NOT_EXPIRED', () => expireRuntimeStartLease(leased, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 31_000,
  }))
  const expired = expireRuntimeStartLease(leased, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 31_001,
  })
  assert.equal(expired.tasks[0].attempts[0].status, 'abandoned')
  assert.equal(expired.tasks[0].nextAttemptAt, 33_001)
  assert.equal(runtimeMemberActivity(expired, 'alice'), 'idle')
})

check('unsafe workspace retry waits for captain authorization and reassignment', () => {
  let state = start(
    lease(team([task('t1', [], 'workspace_write')]), 't1', 'alice', 1_000, 1),
    't1',
    1,
    1_001,
  )
  state = failRuntimeTaskAttempt(state, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_000,
    failureKind: 'partial_workspace_write', disposition: 'retryable',
  })
  assert.equal(runtimeTaskPhase(state.tasks[0], state.tasks, 2_000), 'needs_attention')
  state = authorizeRuntimeTaskRetry(state, { taskId: 't1', now: 2_001, assignee: 'bob' })
  assert.equal(runtimeTaskPhase(state.tasks[0], state.tasks, 2_001), 'ready')
  state = lease(state, 't1', 'bob', 2_001, 2)
  assert.equal(state.tasks[0].attempts[1].assignee, 'bob')
})

check('isolated workspace and idempotent external operations may auto-retry', () => {
  let workspace = start(
    lease(team([task('workspace', [], 'workspace_write')]), 'workspace', 'alice', 1_000, 1),
    'workspace',
    1,
    1_001,
  )
  workspace = failRuntimeTaskAttempt(workspace, {
    taskId: 'workspace', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_000,
    failureKind: 'temporary', disposition: 'retryable', safety: { workspaceIsolated: true },
  })
  assert.equal(runtimeTaskPhase(workspace.tasks[0], workspace.tasks, 4_000), 'ready')

  let external = start(
    lease(team([task('external', [], 'external_side_effect')]), 'external', 'alice', 1_000, 1),
    'external',
    1,
    1_001,
  )
  external = failRuntimeTaskAttempt(external, {
    taskId: 'external', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_000,
    failureKind: 'temporary', disposition: 'retryable', safety: { idempotentExternalOperation: true },
  })
  assert.equal(runtimeTaskPhase(external.tasks[0], external.tasks, 4_000), 'ready')
})

check('invariants reject duplicate active attempts, invalid time, and dependency cycles', () => {
  const invalid = team([
    {
      ...task('t1', ['t2']),
      attempts: [
        {
          id: 'a1', number: 1, assignee: 'alice', status: 'leased', leaseId: 'l1',
          leasedAt: 10, startDeadlineAt: 5,
        },
        {
          id: 'a2', number: 2, assignee: 'alice', status: 'leased', leaseId: 'l2',
          leasedAt: 10, startDeadlineAt: 40,
        },
      ],
    },
    task('t2', ['t1']),
  ])
  const errors = runtimeTeamInvariantErrors(invalid)
  assert.ok(errors.some((error) => error.includes('multiple active attempts')))
  assert.ok(errors.some((error) => error.includes('start deadline before its lease')))
  assert.ok(errors.some((error) => error.includes('dependency cycle')))
})

check('legacy migration is deterministic and never revives unproven active work', () => {
  const legacy = {
    members: [
      { name: 'alice', status: 'working' },
      { name: 'retired', status: 'removed' },
    ],
    tasks: [
      {
        id: 'done', status: 'completed', assignee: 'alice', dependencies: [],
        createdAt: 100, updatedAt: 200,
      },
      {
        id: 'old-running', status: 'in_progress', assignee: 'alice', dependencies: ['done'],
        output: 'partial output', createdAt: 300, updatedAt: 400,
      },
    ],
  }
  const migrated = migrateLegacyRuntimeTeam(legacy, { now: 1_000 })
  assert.deepEqual(migrated, migrateLegacyRuntimeTeam(legacy, { now: 1_000 }))
  assert.equal(migrated.members[0].status, 'active')
  assert.equal(migrated.tasks[0].outcome, 'completed')
  assert.equal(migrated.tasks[0].result.unresolved.length, 1)
  assert.equal(migrated.tasks[1].attempts[0].status, 'abandoned')
  assert.equal(runtimeTaskPhase(migrated.tasks[1], migrated.tasks, 1_000), 'needs_attention')
  assert.equal(runtimeMemberActivity(migrated, 'alice'), 'idle')
})

check('runtime JSON parser accepts a round-trip and rejects malformed state', () => {
  const state = team([task('t1')])
  assert.deepEqual(parseRuntimeTeamRecord(JSON.parse(JSON.stringify(state))), state)
  expectCode('INVALID_RUNTIME_DOCUMENT', () => parseRuntimeTeamRecord({ schemaVersion: 2 }))
  const cyclic = team([task('t1', ['t2']), task('t2', ['t1'])])
  expectCode('INVALID_RUNTIME_STATE', () => parseRuntimeTeamRecord(cyclic))
})

check('monitor expires an unacknowledged lease and emits retry events', () => {
  const leased = lease(team([task('t1')]), 't1', 'alice', 1_000, 1)
  const tick = reconcileRuntimeMonitor(leased, { alice: { activity: 'inactive' } }, 31_001)
  assert.equal(tick.team.tasks[0].attempts[0].status, 'abandoned')
  assert.equal(tick.team.tasks[0].nextAttemptAt, 33_001)
  assert.deepEqual(tick.events.map((event) => event.kind), ['task.lease_expired', 'task.retry_scheduled'])
  assert.deepEqual(tick.effects, [])
})

check('monitor persists stopping before interrupt and waits for stop confirmation', () => {
  const running = start(lease(team([task('t1')]), 't1', 'alice', 1_000, 1), 't1', 1, 1_001)
  const timedOut = reconcileRuntimeMonitor(running, { alice: { activity: 'running' } }, 601_002)
  assert.equal(timedOut.team.tasks[0].attempts[0].status, 'stopping')
  assert.equal(timedOut.effects[0].reason, 'runtime_timeout')
  assert.deepEqual(timedOut.events.map((event) => event.kind), ['task.stop_requested'])

  const stillStopping = reconcileRuntimeMonitor(
    timedOut.team, { alice: { activity: 'running' } }, 601_003,
  )
  assert.equal(stillStopping.team, timedOut.team)
  assert.equal(stillStopping.effects[0].reason, 'stop_pending')
  assert.deepEqual(stillStopping.events, [])

  const confirmed = reconcileRuntimeMonitor(
    stillStopping.team, { alice: { activity: 'inactive' } }, 601_004,
  )
  assert.equal(confirmed.team.tasks[0].attempts[0].status, 'timed_out')
  assert.equal(runtimeMemberActivity(confirmed.team, 'alice'), 'idle')
  assert.deepEqual(confirmed.events.map((event) => event.kind), [
    'task.stop_confirmed', 'task.retry_scheduled',
  ])
})

check('monitor uses exact token usage and only reliable stall signals', () => {
  const policy = { ...DEFAULT_RUNTIME_POLICY, maxTokensPerAttempt: 100 }
  const running = startRuntimeTaskAttempt(
    acquireRuntimeTaskLease(team([task('t1')]), {
      taskId: 't1', assignee: 'alice', now: 1_000,
      ids: { attemptId: 'attempt-1', leaseId: 'lease-1' }, policy,
    }),
    { taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 1_001, policy },
  )
  const below = reconcileRuntimeMonitor(running, {
    alice: { activity: 'running', tokensUsed: 99, progressSignalReliable: false },
  }, 130_000, policy)
  assert.equal(below.team.tasks[0].attempts[0].status, 'running')
  const reached = reconcileRuntimeMonitor(running, {
    alice: { activity: 'running', tokensUsed: 100, progressSignalReliable: false },
  }, 2_000, policy)
  assert.equal(reached.team.tasks[0].attempts[0].status, 'stopping')
  assert.equal(reached.effects[0].reason, 'max_tokens')
})

check('monitor abandons a vanished runtime and respects side-effect safety', () => {
  const readOnly = start(lease(team([task('read')]), 'read', 'alice', 1_000, 1), 'read', 1, 1_001)
  const readTick = reconcileRuntimeMonitor(readOnly, { alice: { activity: 'inactive' } }, 2_000)
  assert.equal(runtimeTaskPhase(readTick.team.tasks[0], readTick.team.tasks, 2_000), 'retry_wait')

  const write = start(
    lease(team([task('write', [], 'workspace_write')]), 'write', 'alice', 1_000, 1),
    'write',
    1,
    1_001,
  )
  const writeTick = reconcileRuntimeMonitor(write, { alice: { activity: 'inactive' } }, 2_000)
  assert.equal(runtimeTaskPhase(writeTick.team.tasks[0], writeTick.team.tasks, 2_000), 'needs_attention')
  assert.equal(writeTick.events.at(-1).kind, 'task.needs_attention')
  assert.equal(writeTick.events.at(-1).priority, 'high')
})

check('monitor cleans up a completed member only after the grace period', () => {
  const running = start(lease(team([task('t1')]), 't1', 'alice', 1_000, 1), 't1', 1, 1_001)
  const completed = completeRuntimeTaskAttempt(running, {
    taskId: 't1', attemptId: 'attempt-1', leaseId: 'lease-1', now: 2_000, result,
  })
  assert.deepEqual(
    reconcileRuntimeMonitor(completed, { alice: { activity: 'running' } }, 7_000).effects,
    [],
  )
  const cleanup = reconcileRuntimeMonitor(completed, { alice: { activity: 'running' } }, 7_001)
  assert.equal(cleanup.effects[0].reason, 'completion_cleanup')
  assert.deepEqual(cleanup.events.map((event) => event.kind), ['member.completion_cleanup_requested'])
})

console.log(`runtime-state verification passed (${checks} checks)`)
