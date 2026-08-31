/**
 * DSH-Agent-loop session event types — pure types only, zero imports.
 *
 * This file intentionally imports nothing: both the host program (the
 * emitter in `events.ts`) and the browser program (the Conversation Node
 * definition) must be able to load these types and the `SessionEventMap`
 * declaration merge without pulling in host-side `Context` augmentations
 * (dsh-session's index declares `Context.sessions: SessionStore`, which
 * collides with the browser runtime's `ISessions` under the same name).
 * @module dsh-agent-loop/event-types
 */
/** Opens one team record: the captain created the team. */
export interface DshAgentLoopTeamCreatedData {
    readonly teamId: string;
    /** The captain session that owns this team (UI follows it). */
    readonly captainSessionId: string;
    readonly name: string;
    readonly description?: string;
}
/** Records one member after its continuable subagent is spawned. */
export interface DshAgentLoopMemberAddedData {
    readonly teamId: string;
    readonly memberId: string;
    readonly name: string;
    readonly role?: string;
}
/** Marks one member removed. */
export interface DshAgentLoopMemberRemovedData {
    readonly teamId: string;
    readonly memberId: string;
}
/** Records one task in the team's task list. */
export interface DshAgentLoopTaskCreatedData {
    readonly teamId: string;
    readonly taskId: string;
    readonly subject: string;
    readonly dependencies: readonly string[];
    readonly assignee?: string;
}
/** Records one task status/assignee/output transition. */
export interface DshAgentLoopTaskUpdatedData {
    readonly teamId: string;
    readonly taskId: string;
    readonly status: string;
    readonly assignee?: string;
    readonly output?: string;
}
/** Closes one team record: the team was deleted. */
export interface DshAgentLoopTeamDeletedData {
    readonly teamId: string;
}
/** Records one mailbox message sent between team agents. */
export interface DshAgentLoopMessageSentData {
    readonly teamId: string;
    readonly messageId: string;
    /** `captain` or a member name. */
    readonly from: string;
    /** `captain` or a member name. */
    readonly to: string;
    readonly content: string;
    readonly ts: number;
}
declare module '@deepseek-ai/dsh-session/types' {
    interface SessionEventMap {
        /**
         * Opens one team record.
         * @param data - stable team identity and display name.
         */
        'dsh-agent-loop/team-created': DshAgentLoopTeamCreatedData;
        /**
         * Records one team member.
         * @param data - team identity, member child session, and display identity.
         */
        'dsh-agent-loop/member-added': DshAgentLoopMemberAddedData;
        /**
         * Records one member removal.
         * @param data - team identity and the member's child session id.
         */
        'dsh-agent-loop/member-removed': DshAgentLoopMemberRemovedData;
        /**
         * Records one task creation.
         * @param data - team identity, task id, subject, dependencies, assignee.
         */
        'dsh-agent-loop/task-created': DshAgentLoopTaskCreatedData;
        /**
         * Records one task transition.
         * @param data - team identity, task id, and the new status/assignee/output.
         */
        'dsh-agent-loop/task-updated': DshAgentLoopTaskUpdatedData;
        /**
         * Records one mailbox message.
         * @param data - team identity, sender, recipient, and content.
         */
        'dsh-agent-loop/message-sent': DshAgentLoopMessageSentData;
        /**
         * Closes one team record after deletion.
         * @param data - stable team identity.
         */
        'dsh-agent-loop/team-deleted': DshAgentLoopTeamDeletedData;
    }
}
/** The full set of `dsh-agent-loop/*` event names. */
export type DshAgentLoopEventType = 'dsh-agent-loop/team-created' | 'dsh-agent-loop/member-added' | 'dsh-agent-loop/member-removed' | 'dsh-agent-loop/task-created' | 'dsh-agent-loop/task-updated' | 'dsh-agent-loop/message-sent' | 'dsh-agent-loop/team-deleted';
