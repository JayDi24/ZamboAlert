// Accept / Arrived taps made while offline are kept here and sent once the phone
// reconnects. No React Native imports, so it can be tested with plain `node --test`.
import type { Assignment, AssignmentStatus } from './assignment';

export type AssignmentAction = 'accept' | 'arrived';

/** An action waiting to be sent, tied to the assignment it was tapped on. */
export interface QueuedAssignmentAction {
  action: AssignmentAction;
  key: string;
}

const STATUS_RANK: Record<AssignmentStatus, number> = { assigned: 0, accepted: 1, arrived: 2 };
const ACTION_STATUS: Record<AssignmentAction, AssignmentStatus> = { accept: 'accepted', arrived: 'arrived' };

export function assignmentKey(a: Assignment | null): string | null {
  return a ? `${a.targetType}:${a.targetId}` : null;
}

/** The assignment as it will look once the action reaches the server. */
export function withLocalStatus(a: Assignment, action: AssignmentAction, now: string): Assignment {
  const status = ACTION_STATUS[action];
  if (STATUS_RANK[a.status] >= STATUS_RANK[status]) return a;
  return {
    ...a,
    status,
    acceptedAt: a.acceptedAt ?? now,
    arrivedAt: status === 'arrived' ? now : a.arrivedAt,
  };
}

/** Queues an action; Arrived also covers Accept on the server, so it is never downgraded. */
export function queueAction(
  prev: QueuedAssignmentAction | null,
  assignment: Assignment,
  action: AssignmentAction,
): QueuedAssignmentAction {
  const key = assignmentKey(assignment) as string;
  if (prev && prev.key === key && prev.action === 'arrived') return prev;
  return { action, key };
}

/**
 * What to do with a queued action once the server's current assignment is known.
 * - send:    still the same assignment and not yet at that step on the server
 * - done:    the server is already at (or past) that step
 * - drop:    the assignment changed or closed while offline; do not send
 */
export function replayDecision(
  queued: QueuedAssignmentAction,
  server: Assignment | null,
): 'send' | 'done' | 'drop' {
  if (!server || assignmentKey(server) !== queued.key) return 'drop';
  if (STATUS_RANK[server.status] >= STATUS_RANK[ACTION_STATUS[queued.action]]) return 'done';
  return 'send';
}

/** The assignment and any unsent Accept/Arrived, as kept on the phone across restarts. */
export interface SavedAssignmentState {
  assignment: Assignment;
  queued: QueuedAssignmentAction | null;
}

const STATUSES = new Set(['assigned', 'accepted', 'arrived']);

/** The saved state if it is complete and consistent, otherwise null. */
export function parseSavedAssignmentState(raw: unknown): SavedAssignmentState | null {
  if (!raw || typeof raw !== 'object') return null;
  const { assignment, queued } = raw as { assignment?: unknown; queued?: unknown };
  if (!assignment || typeof assignment !== 'object') return null;
  const a = assignment as Assignment;
  if ((a.targetType !== 'alert' && a.targetType !== 'victim') || typeof a.targetId !== 'string' || !a.targetId) {
    return null;
  }
  if (!STATUSES.has(a.status) || typeof a.targetName !== 'string') return null;
  let q: QueuedAssignmentAction | null = null;
  if (queued && typeof queued === 'object') {
    const candidate = queued as QueuedAssignmentAction;
    // A queued action only belongs to the assignment it was tapped on.
    if ((candidate.action === 'accept' || candidate.action === 'arrived') && candidate.key === assignmentKey(a)) {
      q = { action: candidate.action, key: candidate.key };
    }
  }
  return { assignment: a, queued: q };
}
