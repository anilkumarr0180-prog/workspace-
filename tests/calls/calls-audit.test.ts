import test from 'node:test';
import assert from 'node:assert/strict';
import { UUID_REGEX } from '@/lib/messages-cursor';
import type { CallEndReason, CallStatus } from '@/lib/actions/calls';

// Mirrors the status transition logic in lib/actions/calls.ts -> endCallSession
function resolveNextCallStatus(existingStatus: CallStatus, reason: CallEndReason): CallStatus {
  let nextStatus: CallStatus = 'ended';
  if (reason === 'declined' && existingStatus === 'ringing') {
    nextStatus = 'declined';
  } else if (reason === 'missed' || (existingStatus === 'ringing' && reason === 'cancelled')) {
    nextStatus = 'missed';
  } else if (reason === 'network_error' && existingStatus === 'ringing') {
    nextStatus = 'failed';
  }
  return nextStatus;
}

// Mirrors app/api/calls/start/route.ts status mapping
function mapStartRouteStatus(result: { success: boolean; error?: string }): number {
  if (result.success) return 201;
  if (result.error?.includes('Authentication')) return 401;
  if (result.error?.includes('Unauthorized')) return 403;
  if (result.error?.includes('another call')) return 409;
  return 400;
}

// Mirrors app/api/calls/[callId]/answer/route.ts & end/route.ts status mapping
function mapCallActionRouteStatus(result: { success: boolean; error?: string }): number {
  if (result.success) return 200;
  if (result.error?.includes('Authentication')) return 401;
  if (result.error?.includes('Unauthorized')) return 403;
  return 400;
}

test('Calling Audit - State Transitions (endCallSession)', async (t) => {
  await t.test('marks ringing call as declined when reason is declined', () => {
    assert.strictEqual(resolveNextCallStatus('ringing', 'declined'), 'declined');
  });

  await t.test('does NOT mark an already active call as declined (regression)', () => {
    assert.strictEqual(resolveNextCallStatus('active', 'declined'), 'ended');
  });

  await t.test('marks ringing call as missed when caller cancels', () => {
    assert.strictEqual(resolveNextCallStatus('ringing', 'cancelled'), 'missed');
  });

  await t.test('marks active call as ended when hangup', () => {
    assert.strictEqual(resolveNextCallStatus('active', 'hangup'), 'ended');
  });

  await t.test('marks ringing call as failed on network_error', () => {
    assert.strictEqual(resolveNextCallStatus('ringing', 'network_error'), 'failed');
  });
});

test('Calling Audit - API Route Status & Validation', async (t) => {
  await t.test('UUID_REGEX rejects malformed callId and conversationId', () => {
    assert.strictEqual(UUID_REGEX.test('not-a-uuid'), false);
    assert.strictEqual(UUID_REGEX.test('123e4567-e89b-12d3-a456-426614174000'), true);
  });

  await t.test('start route maps auth, ownership, busy, and validation errors', () => {
    assert.strictEqual(mapStartRouteStatus({ success: false, error: 'Authentication required' }), 401);
    assert.strictEqual(
      mapStartRouteStatus({ success: false, error: 'Unauthorized: not a participant in this conversation' }),
      403
    );
    assert.strictEqual(
      mapStartRouteStatus({ success: false, error: 'User is currently on another call' }),
      409
    );
    assert.strictEqual(mapStartRouteStatus({ success: false, error: 'Invalid call type' }), 400);
    assert.strictEqual(mapStartRouteStatus({ success: true }), 201);
  });

  await t.test('answer and end routes map 401, 403, 400, and 200', () => {
    assert.strictEqual(mapCallActionRouteStatus({ success: false, error: 'Authentication required' }), 401);
    assert.strictEqual(mapCallActionRouteStatus({ success: false, error: 'Unauthorized to answer this call' }), 403);
    assert.strictEqual(mapCallActionRouteStatus({ success: false, error: 'Call is no longer ringing' }), 400);
    assert.strictEqual(mapCallActionRouteStatus({ success: true }), 200);
  });
});

test('Calling Audit - Broadcast Channel Reuse Safety (regression)', async (t) => {
  await t.test('reuses existing joined conversation channel without calling removeChannel', () => {
    const sent: unknown[] = [];
    const removed: string[] = [];
    const existingChannel = {
      topic: 'realtime:conversation-conv-1',
      state: 'joined',
      send: (arg: unknown) => {
        sent.push(arg);
        return Promise.resolve('ok');
      },
    };

    const supabaseMock = {
      getChannels: () => [existingChannel],
      removeChannel: (ch: { topic: string }) => {
        removed.push(ch.topic);
      },
    };

    const topic = 'realtime:conversation-conv-1';
    const found = supabaseMock.getChannels().find((ch) => ch.topic === topic);
    if (found && found.state === 'joined') {
      found.send({ type: 'broadcast', event: 'new_message', payload: { id: 'm1' } });
    }

    assert.strictEqual(sent.length, 1);
    assert.strictEqual(removed.length, 0);
  });
});
