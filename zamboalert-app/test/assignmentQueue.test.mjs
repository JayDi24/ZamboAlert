import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assignmentKey,
  queueAction,
  replayDecision,
  withLocalStatus,
} from '../src/rescuer/services/assignmentQueue.ts';

const NOW = '2026-12-06T10:00:00.000Z';

function assignment(over = {}) {
  return {
    targetType: 'alert',
    targetId: 'sos-1',
    targetName: 'Ana Cruz',
    status: 'assigned',
    assignedAt: '2026-12-06T09:00:00.000Z',
    acceptedAt: null,
    arrivedAt: null,
    target: null,
    ...over,
  };
}

test('accept offline shows the assignment as accepted', () => {
  const a = withLocalStatus(assignment(), 'accept', NOW);
  assert.equal(a.status, 'accepted');
  assert.equal(a.acceptedAt, NOW);
  assert.equal(a.arrivedAt, null);
});

test('arrived offline fills both timestamps', () => {
  const a = withLocalStatus(assignment(), 'arrived', NOW);
  assert.equal(a.status, 'arrived');
  assert.equal(a.acceptedAt, NOW);
  assert.equal(a.arrivedAt, NOW);
});

test('never moves an assignment backwards', () => {
  const arrived = assignment({ status: 'arrived', acceptedAt: 'x', arrivedAt: 'y' });
  assert.equal(withLocalStatus(arrived, 'accept', NOW), arrived);
});

test('arrived is not downgraded by a later accept on the same assignment', () => {
  const a = assignment();
  const first = queueAction(null, a, 'arrived');
  assert.deepEqual(queueAction(first, a, 'accept'), first);
  assert.deepEqual(queueAction(queueAction(null, a, 'accept'), a, 'arrived'), {
    action: 'arrived',
    key: assignmentKey(a),
  });
});

test('replay sends only while the server still has the same assignment behind that step', () => {
  const queued = queueAction(null, assignment(), 'arrived');
  assert.equal(replayDecision(queued, assignment()), 'send');
  assert.equal(replayDecision(queued, assignment({ status: 'accepted' })), 'send');
  assert.equal(replayDecision(queued, assignment({ status: 'arrived' })), 'done');
});

test('replay drops the action when the assignment changed or closed offline', () => {
  const queued = queueAction(null, assignment(), 'accept');
  assert.equal(replayDecision(queued, null), 'drop');
  assert.equal(replayDecision(queued, assignment({ targetId: 'sos-2' })), 'drop');
  assert.equal(replayDecision(queued, assignment({ targetType: 'victim' })), 'drop');
});
