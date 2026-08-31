/**
 * Pure host-side monitor reconciliation for runtime-controlled tasks.
 *
 * The function returns durable state plus explicit effects. Adapters persist
 * the state first, then execute effects such as DSH interrupt. Re-running a
 * scan is safe: a stopping attempt keeps its lease and re-emits the interrupt
 * effect until the runtime is observed inactive.
 * @module dsh-agent-loop/runtime-monitor
 */
import { type RuntimePolicy, type RuntimeTeamRecord } from './runtime-state.ts';
export type RuntimeObservedActivity = 'running' | 'inactive' | 'unavailable';
export interface RuntimeMemberObservation {
    activity: RuntimeObservedActivity;
    /** Exact Runtime usage when available; never inferred from text length. */
    tokensUsed?: number;
    /** True only when `lastProgressAt` comes from a reliable lifecycle signal. */
    progressSignalReliable?: boolean;
}
export type RuntimeMonitorEffect = {
    kind: 'interrupt_member';
    memberName: string;
    taskId: string;
    attemptId: string;
    reason: 'runtime_timeout' | 'max_tokens' | 'stalled' | 'stop_pending' | 'completion_cleanup';
    dedupeKey: string;
};
export type RuntimeCaptainEventKind = 'task.lease_expired' | 'task.abandoned' | 'task.stop_requested' | 'task.stop_confirmed' | 'task.retry_scheduled' | 'task.needs_attention' | 'task.exhausted' | 'member.completion_cleanup_requested';
export interface RuntimeCaptainEvent {
    kind: RuntimeCaptainEventKind;
    priority: 'normal' | 'high';
    taskId: string;
    attemptId: string;
    assignee: string;
    at: number;
    reason?: string;
    nextAttemptAt?: number;
    dedupeKey: string;
}
export interface RuntimeMonitorResult {
    team: RuntimeTeamRecord;
    effects: RuntimeMonitorEffect[];
    events: RuntimeCaptainEvent[];
}
/** Reconcile one monitor tick without timers, filesystem access, or DSH calls. */
export declare function reconcileRuntimeMonitor(team: RuntimeTeamRecord, observations: Readonly<Record<string, RuntimeMemberObservation | undefined>>, now: number, policy?: RuntimePolicy): RuntimeMonitorResult;
