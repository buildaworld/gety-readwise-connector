import assert from 'node:assert/strict';
import {
	CURSOR_OVERLAP_MS,
	emptyState,
	normalizeState,
	overlapCursor,
	STATE_VERSION,
} from './state.ts';

Deno.test('emptyState starts a library from scratch', () => {
	const state = emptyState();
	assert.equal(state.version, STATE_VERSION);
	assert.equal(state.cursor, null);
	assert.deepEqual(state.ids, []);
	assert.equal(state.resumeCursor, null);
	assert.equal(state.pollsSinceReconcile, 0);
	assert.equal(state.collapses, 0);
	assert.equal(state.v2Collapses, 0);
	assert.equal(state.lastReindex, null);
});

Deno.test('normalizeState rejects anything that is not an object', () => {
	assert.deepEqual(normalizeState(null), emptyState());
	assert.deepEqual(normalizeState(undefined), emptyState());
	assert.deepEqual(normalizeState('2026-01-01T00:00:00Z'), emptyState());
	assert.deepEqual(normalizeState([1, 2, 3]), emptyState());
});

Deno.test('normalizeState keeps a well-formed state', () => {
	const state = normalizeState({
		version: 2,
		scope: 'highlights=true;feed=false',
		content: 'full=true',
		extract: '3',
		cursor: '2026-02-02T00:00:00.000Z',
		ids: ['a', 'b'],
		resumeCursor: null,
		pollsSinceReconcile: 7,
		collapses: 0,
		v2Collapses: 2,
		lastReindex: 'all',
		titles: {},
		authors: {},
		v2ids: [],
	});
	assert.deepEqual(state, {
		version: 2,
		scope: 'highlights=true;feed=false',
		content: 'full=true',
		extract: '3',
		cursor: '2026-02-02T00:00:00.000Z',
		ids: ['a', 'b'],
		resumeCursor: null,
		pollsSinceReconcile: 7,
		collapses: 0,
		v2Collapses: 2,
		lastReindex: 'all',
		titles: {},
		authors: {},
		v2ids: [],
	});
});

Deno.test('normalizeState drops fields it cannot trust', () => {
	const state = normalizeState({
		version: 'two',
		scope: 3,
		cursor: '',
		ids: ['a', '', 7, 'a', null, 'b'],
		pollsSinceReconcile: -2,
		lastReindex: '',
	});
	assert.equal(state.version, STATE_VERSION);
	assert.equal(state.scope, null);
	assert.equal(state.cursor, null);
	assert.deepEqual(state.ids, ['a', 'b']);
	assert.equal(state.resumeCursor, null);
	assert.equal(state.pollsSinceReconcile, 0);
	assert.equal(state.collapses, 0);
	assert.equal(state.v2Collapses, 0);
	assert.equal(state.lastReindex, null);
});

Deno.test('normalizeState ignores a missing ids array', () => {
	assert.deepEqual(normalizeState({ cursor: '2026-01-01T00:00:00Z' }).ids, []);
});

Deno.test('overlapCursor steps back far enough to re-read the boundary', () => {
	assert.equal(
		overlapCursor('2026-02-02T00:00:00.000Z'),
		new Date(Date.parse('2026-02-02T00:00:00.000Z') - CURSOR_OVERLAP_MS)
			.toISOString(),
	);
	assert.equal(
		overlapCursor('2026-02-02T00:00:00.000Z', 1000),
		'2026-02-01T23:59:59.000Z',
	);
});

Deno.test('overlapCursor leaves a cursor it cannot parse alone', () => {
	// The API then rejects it, and the poll restarts from a full pass.
	assert.equal(overlapCursor('not-a-timestamp'), 'not-a-timestamp');
});
