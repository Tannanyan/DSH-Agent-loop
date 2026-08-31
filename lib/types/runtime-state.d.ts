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
export type RuntimeTaskOutcome = 'open' | 'completed' | 'failed' | 'cancelled';
/** A task's derived orchestration phase. */
export type RuntimeTaskPhase = 'blocked' | 'ready' | 'leased' | 'running' | 'stopping' | 'retry_wait' | 'needs_attention' | 'terminal';
/** One execution attempt's lifecycle. */
export type RuntimeAttemptStatus = 'leased' | 'running' | 'stopping' | 'succeeded' | 'failed' | 'timed_out' | 'interrupted' | 'abandoned';
/** How safely a failed attempt can be repeated. */
export type TaskExecutionMode = 'read_only' | 'workspace_write' | 'external_side_effect';
/** Persistent membership, intentionally separate from derived activity. */
export type RuntimeMemberStatus = 'active' | 'removed';
/** Derived member activity presented to the captain/UI. */
export type RuntimeMemberActivity = 'idle' | 'working' | 'stopping' | 'unavailable' | 'removed';
/** Terminal task result used for handoff and integration. */
export interface RuntimeTaskResult {
    summary: string;
    artifacts: string[];
    checks: string[];
    unresolved: string[];
}
/** Why an open task cannot be retried automatically. */
export interface RuntimeTaskAttention {
    reason: string;
    attemptId: string;
    createdAt: number;
}
/** One immutable-in-history execution attempt. */
export interface RuntimeTaskAttempt {
    id: string;
    number: number;
    assignee: string;
    status: RuntimeAttemptStatus;
    leaseId: string;
    leasedAt: number;
    startDeadlineAt: number;
    startedAt?: number;
    runDeadlineAt?: number;
    lastProgressAt?: number;
    stopRequestedAt?: number;
    pendingTerminalStatus?: 'timed_out' | 'interrupted';
    endedAt?: number;
    failureKind?: string;
    failureMessage?: string;
}
/** Runtime-control projection for one task. */
export interface RuntimeTaskRecord {
    id: string;
    dependencies: string[];
    outcome: RuntimeTaskOutcome;
    executionMode: TaskExecutionMode;
    assignee?: string;
    attempts: RuntimeTaskAttempt[];
    nextAttemptAt?: number;
    attention?: RuntimeTaskAttention;
    result?: RuntimeTaskResult;
}
/** Minimal member record required by the pure scheduler. */
export interface RuntimeMemberRecord {
    name: string;
    status: RuntimeMemberStatus;
}
/** Minimal team record required by the pure scheduler. */
export interface RuntimeTeamRecord {
    schemaVersion: 2;
    members: RuntimeMemberRecord[];
    tasks: RuntimeTaskRecord[];
}
/** Runtime-control defaults confirmed for the first implementation. */
export interface RuntimePolicy {
    monitorIntervalMs: number;
    startAckTimeoutMs: number;
    maxAttemptRuntimeMs: number;
    completionGraceMs: number;
    maxAttempts: number;
    retryDelaysMs: readonly number[];
    stallTimeoutMs: number;
    maxTokensPerAttempt?: number;
}
export declare const DEFAULT_RUNTIME_POLICY: RuntimePolicy;
/** Stable ids supplied by the persistence/integration layer. */
export interface RuntimeLeaseIds {
    attemptId: string;
    leaseId: string;
}
/** Conditions that make an automatic retry safe. */
export interface RuntimeRetrySafety {
    workspaceIsolated?: boolean;
    idempotentExternalOperation?: boolean;
}
/** Error with a stable machine-readable code for tool adapters and tests. */
export declare class RuntimeStateError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
/** Whether an attempt still owns the task lease. */
export declare function isActiveRuntimeAttempt(attempt: RuntimeTaskAttempt): boolean;
/** The only active attempt of a task, or undefined. Invalid duplicates are rejected. */
export declare function activeRuntimeAttempt(task: RuntimeTaskRecord): RuntimeTaskAttempt | undefined;
/** Derive a task phase from durable facts at one instant. */
export declare function runtimeTaskPhase(task: RuntimeTaskRecord, tasks: readonly RuntimeTaskRecord[], now: number): RuntimeTaskPhase;
/** Derive member activity from active leases; runtime availability is an observation override. */
export declare function runtimeMemberActivity(team: RuntimeTeamRecord, memberName: string, runtimeAvailable?: boolean): RuntimeMemberActivity;
/** Tasks ready to receive a lease, in the team's stable task order. */
export declare function readyRuntimeTaskIds(team: RuntimeTeamRecord, now: number): string[];
/** Acquire one exclusive task lease for one idle member. */
export declare function acquireRuntimeTaskLease(team: RuntimeTeamRecord, input: {
    taskId: string;
    assignee: string;
    now: number;
    ids: RuntimeLeaseIds;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Confirm that a leased member started work before its acknowledgement deadline. */
export declare function startRuntimeTaskAttempt(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Record reliable progress without extending the absolute runtime deadline. */
export declare function recordRuntimeTaskProgress(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Atomically finish a task and release its member by terminalizing the attempt. */
export declare function completeRuntimeTaskAttempt(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    result: RuntimeTaskResult;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Finish a cooperative failure and either schedule retry, request attention, or fail the task. */
export declare function failRuntimeTaskAttempt(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    failureKind: string;
    failureMessage?: string;
    disposition: 'retryable' | 'needs_attention' | 'final';
    safety?: RuntimeRetrySafety;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Request asynchronous interruption; the lease remains owned until stop confirmation. */
export declare function requestRuntimeTaskStop(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    terminalStatus: 'timed_out' | 'interrupted';
    failureKind: string;
    failureMessage?: string;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Confirm an interrupted runtime stopped, then release the lease and apply retry policy. */
export declare function confirmRuntimeTaskStopped(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    disposition?: 'retryable' | 'needs_attention' | 'final';
    safety?: RuntimeRetrySafety;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Expire a lease that was never acknowledged; no task instructions should have run yet. */
export declare function expireRuntimeStartLease(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/**
 * Settle an active attempt whose runtime ended or became unrecoverable without
 * submitting a terminal task result.
 */
export declare function abandonRuntimeTaskAttempt(team: RuntimeTeamRecord, input: {
    taskId: string;
    attemptId: string;
    leaseId: string;
    now: number;
    failureKind: string;
    failureMessage?: string;
    disposition?: 'retryable' | 'needs_attention' | 'final';
    safety?: RuntimeRetrySafety;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Captain-authorized release of a task waiting for attention back into ready state. */
export declare function authorizeRuntimeTaskRetry(team: RuntimeTeamRecord, input: {
    taskId: string;
    now: number;
    assignee?: string;
    policy?: RuntimePolicy;
}): RuntimeTeamRecord;
/** Return invariant violations without mutating or throwing on the first one. */
export declare function runtimeTeamInvariantErrors(team: RuntimeTeamRecord, policy?: RuntimePolicy): string[];
/** Throw when a team violates a runtime-control invariant. */
export declare function assertRuntimeTeam(team: RuntimeTeamRecord, policy?: RuntimePolicy): void;
