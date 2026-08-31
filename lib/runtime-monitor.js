/**
 * Pure host-side monitor reconciliation for runtime-controlled tasks.
 *
 * The function returns durable state plus explicit effects. Adapters persist
 * the state first, then execute effects such as DSH interrupt. Re-running a
 * scan is safe: a stopping attempt keeps its lease and re-emits the interrupt
 * effect until the runtime is observed inactive.
 * @module dsh-agent-loop/runtime-monitor
 */
import { abandonRuntimeTaskAttempt, activeRuntimeAttempt, assertRuntimeTeam, confirmRuntimeTaskStopped, DEFAULT_RUNTIME_POLICY, expireRuntimeStartLease, isActiveRuntimeAttempt, requestRuntimeTaskStop, RuntimeStateError, } from "./runtime-state.js";
/** Reconcile one monitor tick without timers, filesystem access, or DSH calls. */
export function reconcileRuntimeMonitor(team, observations, now, policy = DEFAULT_RUNTIME_POLICY) {
    if (!Number.isFinite(now)) {
        throw new RuntimeStateError('INVALID_TIMESTAMP', 'monitor time must be finite');
    }
    assertRuntimeTeam(team, policy);
    for (const [memberName, observation] of Object.entries(observations)) {
        if (observation?.tokensUsed !== undefined
            && (!Number.isFinite(observation.tokensUsed) || observation.tokensUsed < 0)) {
            throw new RuntimeStateError('INVALID_RUNTIME_OBSERVATION', `monitor observation for ${memberName} has invalid token usage`);
        }
    }
    let next = team;
    const effects = [];
    const events = [];
    for (const taskId of team.tasks.map((task) => task.id)) {
        const task = requireTask(next, taskId);
        const attempt = activeRuntimeAttempt(task);
        if (attempt === undefined)
            continue;
        const observation = observations[attempt.assignee];
        if (attempt.status === 'leased') {
            if (now > attempt.startDeadlineAt) {
                next = expireRuntimeStartLease(next, {
                    taskId, attemptId: attempt.id, leaseId: attempt.leaseId, now, policy,
                });
                events.push(eventFor('task.lease_expired', task, attempt, now, 'start_ack_timeout'));
                events.push(settlementEvent(requireTask(next, taskId), attempt, now));
            }
            continue;
        }
        if (attempt.status === 'stopping') {
            if (observation?.activity === 'inactive' || observation?.activity === 'unavailable') {
                next = confirmRuntimeTaskStopped(next, {
                    taskId, attemptId: attempt.id, leaseId: attempt.leaseId, now, policy,
                });
                events.push(eventFor('task.stop_confirmed', task, attempt, now, attempt.failureKind));
                events.push(settlementEvent(requireTask(next, taskId), attempt, now));
            }
            else {
                effects.push(interruptEffect(task, attempt, 'stop_pending'));
            }
            continue;
        }
        if (observation?.activity === 'inactive' || observation?.activity === 'unavailable') {
            const reason = observation.activity === 'inactive' ? 'runtime_became_inactive' : 'runtime_unavailable';
            next = abandonRuntimeTaskAttempt(next, {
                taskId,
                attemptId: attempt.id,
                leaseId: attempt.leaseId,
                now,
                failureKind: reason,
                safety: {},
                policy,
            });
            events.push(eventFor('task.abandoned', task, attempt, now, reason));
            events.push(settlementEvent(requireTask(next, taskId), attempt, now));
            continue;
        }
        const stopReason = monitorStopReason(attempt, observation, now, policy);
        if (stopReason !== undefined) {
            next = requestRuntimeTaskStop(next, {
                taskId,
                attemptId: attempt.id,
                leaseId: attempt.leaseId,
                now,
                terminalStatus: 'timed_out',
                failureKind: stopReason,
                policy,
            });
            effects.push(interruptEffect(task, attempt, stopReason));
            events.push(eventFor('task.stop_requested', task, attempt, now, stopReason));
        }
    }
    const latestEndedByMember = new Map();
    for (const task of next.tasks) {
        for (const attempt of task.attempts) {
            if (attempt.endedAt === undefined)
                continue;
            const previous = latestEndedByMember.get(attempt.assignee)?.attempt;
            if (previous?.endedAt !== undefined && previous.endedAt >= attempt.endedAt)
                continue;
            latestEndedByMember.set(attempt.assignee, { task, attempt });
        }
    }
    for (const { task, attempt: succeeded } of latestEndedByMember.values()) {
        if (succeeded.status !== 'succeeded')
            continue;
        // endedAt is guaranteed by the collection pass above.
        const endedAt = succeeded.endedAt;
        if (now <= endedAt + policy.completionGraceMs)
            continue;
        if (observations[succeeded.assignee]?.activity !== 'running')
            continue;
        if (memberHasActiveAttempt(next, succeeded.assignee))
            continue;
        effects.push(interruptEffect(task, succeeded, 'completion_cleanup'));
        events.push(eventFor('member.completion_cleanup_requested', task, succeeded, now, 'completion_grace_exceeded'));
    }
    assertRuntimeTeam(next, policy);
    return { team: next, effects, events };
}
function monitorStopReason(attempt, observation, now, policy) {
    if (attempt.runDeadlineAt !== undefined && now > attempt.runDeadlineAt)
        return 'runtime_timeout';
    if (policy.maxTokensPerAttempt !== undefined
        && observation?.tokensUsed !== undefined
        && observation.tokensUsed >= policy.maxTokensPerAttempt)
        return 'max_tokens';
    if (observation?.progressSignalReliable === true
        && attempt.lastProgressAt !== undefined
        && now > attempt.lastProgressAt + policy.stallTimeoutMs)
        return 'stalled';
    return undefined;
}
function interruptEffect(task, attempt, reason) {
    return {
        kind: 'interrupt_member',
        memberName: attempt.assignee,
        taskId: task.id,
        attemptId: attempt.id,
        reason,
        dedupeKey: `interrupt:${task.id}:${attempt.id}:${reason}`,
    };
}
function eventFor(kind, task, attempt, at, reason) {
    return {
        kind,
        priority: kind === 'task.needs_attention' || kind === 'task.exhausted' ? 'high' : 'normal',
        taskId: task.id,
        attemptId: attempt.id,
        assignee: attempt.assignee,
        at,
        reason,
        dedupeKey: `${kind}:${task.id}:${attempt.id}`,
    };
}
function settlementEvent(task, attempt, at) {
    const settledAttempt = task.attempts.find((candidate) => candidate.id === attempt.id) ?? attempt;
    if (task.outcome === 'failed') {
        return eventFor('task.exhausted', task, settledAttempt, at, settledAttempt.failureKind);
    }
    if (task.attention !== undefined) {
        return eventFor('task.needs_attention', task, settledAttempt, at, task.attention.reason);
    }
    const event = eventFor('task.retry_scheduled', task, settledAttempt, at, settledAttempt.failureKind);
    return { ...event, nextAttemptAt: task.nextAttemptAt };
}
function memberHasActiveAttempt(team, memberName) {
    return team.tasks.some((task) => task.attempts.some((attempt) => attempt.assignee === memberName && isActiveRuntimeAttempt(attempt)));
}
function requireTask(team, taskId) {
    const task = team.tasks.find((candidate) => candidate.id === taskId);
    if (task === undefined)
        throw new Error(`runtime task ${taskId} disappeared during monitor reconciliation`);
    return task;
}
