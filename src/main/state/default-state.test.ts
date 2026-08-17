import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultSettings, createDefaultState } from './default-state.js';

test('createDefaultState returns empty workspaces and tasks', () => {
  const state = createDefaultState();

  assert.equal(state.workspaces.length, 0);
  assert.equal(state.tasks.length, 0);
  assert.equal(state.taskWorkspaces.length, 0);
  assert.equal(state.messages.length, 0);
  assert.equal(state.drafts.length, 0);
  assert.equal(state.agentRuns.length, 0);
  assert.equal(state.agentEvents.length, 0);
  assert.equal(state.approvals.length, 0);
  assert.equal(state.modelConfigs.length, 0);

  assert.deepEqual(state.settings, createDefaultSettings());
});
