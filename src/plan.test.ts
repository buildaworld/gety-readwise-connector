import assert from 'node:assert/strict';
import {
	deletesFor,
	DRIFT_MIN_KNOWN,
	DRIFT_RATIO,
	MAX_CONFIRMED_COLLAPSES,
	planReconcile,
} from './plan.ts';

Deno.test('deletesFor turns ids into delete updates', () => {
	assert.deepEqual(deletesFor(['a', 'b']), [
		{ kind: 'delete', id: 'a' },
		{ kind: 'delete', id: 'b' },
	]);
	assert.deepEqual(deletesFor([]), []);
});

Deno.test('planReconcile names the documents that disappeared', () => {
	const plan = planReconcile(['a', 'b', 'c'], ['a', 'c']);
	assert.deepEqual(plan.missing, ['b']);
	assert.equal(plan.collapsed, false);
	assert.equal(plan.knownCount, 3);
	assert.equal(plan.seenCount, 2);
});

Deno.test('planReconcile withholds the deletes when the enumeration collapses', () => {
	const known = Array.from({ length: 100 }, (_, index) => `doc-${index}`);
	const plan = planReconcile(known, known.slice(0, 10));
	// The plan still names them: whether to act is the caller's decision, so an
	// explicit override can apply them without recomputing.
	assert.equal(plan.missing.length, 90);
	assert.equal(plan.collapsed, true);
	assert.equal(plan.missingCount, 90);
	assert.equal(plan.consecutiveCollapses, 1);
});

Deno.test('planReconcile stops blocking after confirmed collapses', () => {
	const known = Array.from({ length: 100 }, (_, index) => `doc-${index}`);
	const seen = known.slice(0, 10);
	// Three identical answers in a row are a real deletion, not three identical
	// network faults: after the third the guard lets go.
	const second = planReconcile(known, seen, 1);
	assert.equal(second.collapsed, true);
	assert.equal(second.consecutiveCollapses, 2);
	const third = planReconcile(known, seen, 2);
	assert.equal(third.collapsed, false);
	assert.equal(third.consecutiveCollapses, MAX_CONFIRMED_COLLAPSES);
	assert.equal(third.missingCount, 90);
});

Deno.test('planReconcile clears the collapse streak after a healthy walk', () => {
	const plan = planReconcile(['a', 'b'], ['a'], 2);
	assert.equal(plan.consecutiveCollapses, 0);
	assert.equal(plan.collapsed, false);
});

Deno.test('planReconcile tolerates a small library completely emptying', () => {
	// Below the threshold a short enumeration is not yet suspicious: the user
	// may simply have deleted all three documents.
	const plan = planReconcile(['a', 'b', 'c'], []);
	assert.deepEqual(plan.missing, ['a', 'b', 'c']);
	assert.equal(plan.collapsed, false);
});

Deno.test('planReconcile allows a genuine deletion at scale', () => {
	const known = Array.from({ length: 100 }, (_, index) => `doc-${index}`);
	const plan = planReconcile(known, known.slice(1));
	assert.equal(plan.collapsed, false);
	assert.deepEqual(plan.missing, ['doc-0']);
});

Deno.test('planReconcile is exactly at the guard boundary', () => {
	const known = Array.from({ length: DRIFT_MIN_KNOWN }, (_, i) => `d${i}`);
	assert.equal(DRIFT_RATIO, 0.5);
	// Half the index is still at the boundary: `seen < known * 0.5` is false.
	const half = planReconcile(known, known.slice(0, known.length / 2));
	assert.equal(half.collapsed, false);
	const quarter = planReconcile(known, known.slice(0, known.length / 4));
	assert.equal(quarter.collapsed, true);
});

Deno.test('planReconcile accepts explicit thresholds', () => {
	const plan = planReconcile(['a', 'b'], ['a'], 0, 2, 0.9);
	assert.equal(plan.collapsed, true);
	assert.deepEqual(plan.missing, ['b']);
});
