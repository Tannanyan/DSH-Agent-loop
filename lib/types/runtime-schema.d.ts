/**
 * Durable JSON boundary and deterministic legacy migration for runtime control.
 * @module dsh-agent-loop/runtime-schema
 */
import { type RuntimeTeamRecord, type TaskExecutionMode } from './runtime-state.ts';
/** Minimal shape consumed from the project's legacy team state. */
export interface LegacyRuntimeTeam {
    members: Array<{
        name: string;
        status: 'idle' | 'working' | 'removed';
    }>;
    tasks: LegacyRuntimeTask[];
}
/** Minimal legacy task fields required for a safe v1 -> v2 projection. */
export interface LegacyRuntimeTask {
    id: string;
    status: 'pending' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
    assignee?: string;
    dependencies: string[];
    output?: string;
    createdAt: number;
    updatedAt: number;
}
export interface LegacyRuntimeMigrationOptions {
    now: number;
    executionMode?: (task: LegacyRuntimeTask) => TaskExecutionMode;
}
/**
 * Parse a v2 runtime document from untrusted JSON and enforce its invariants.
 * The returned value is safe to pass to pure transitions.
 */
export declare function parseRuntimeTeamRecord(value: unknown): RuntimeTeamRecord;
/**
 * Deterministically project legacy task/member state into the v2 model.
 *
 * Legacy claimed/running records cannot prove that a subagent still owns the
 * work after a restart. They therefore become abandoned history plus
 * `needs_attention`; a captain or recovery adapter must explicitly reconcile
 * them before another attempt can run. Repeating the migration yields the
 * same ids and timestamps.
 */
export declare function migrateLegacyRuntimeTeam(legacy: LegacyRuntimeTeam, options: LegacyRuntimeMigrationOptions): RuntimeTeamRecord;
