import assert from 'node:assert/strict';
import {
	contentBytes,
	contentSignature,
	DEFAULT_RECONCILE_POLLS,
	parseReindex,
	readOptions,
	scopeSignature,
} from './config.ts';
import {
	DEFAULT_MAX_CONTENT_KB,
	MAX_CONTENT_KB,
	MIN_CONTENT_KB,
} from './docs.ts';
import type { ManifestConfig } from './gen/manifest.d.ts';

function config(overrides: Partial<ManifestConfig> = {}): ManifestConfig {
	return {
		token: 'secret',
		include_highlights: true,
		fetch_full_content: true,
		include_feed: false,
		include_v2_book_highlights: false,
		max_content_kb: 512,
		reconcile_deletes: true,
		reconcile_interval_polls: DEFAULT_RECONCILE_POLLS,
		reindex: '',
		...overrides,
	};
}

Deno.test('readOptions coerces the defaults', () => {
	const options = readOptions(config());
	assert.equal(options.token, 'secret');
	assert.equal(options.includeHighlights, true);
	assert.equal(options.includeFeed, false);
	assert.equal(options.fetchFullContent, true);
	assert.equal(options.reconcileDeletes, true);
	assert.equal(options.reconcileIntervalPolls, DEFAULT_RECONCILE_POLLS);
	assert.equal(options.reindex, null);
});

Deno.test('readOptions accepts the strings a stored config can carry', () => {
	const options = readOptions(
		config({
			include_highlights: 'false' as unknown as boolean,
			include_feed: 'yes' as unknown as boolean,
			fetch_full_content: '0' as unknown as boolean,
			reconcile_deletes: '1' as unknown as boolean,
			reconcile_interval_polls: '48' as unknown as number,
		}),
	);
	assert.equal(options.includeHighlights, false);
	assert.equal(options.includeFeed, true);
	assert.equal(options.fetchFullContent, false);
	assert.equal(options.reconcileDeletes, true);
	assert.equal(options.reconcileIntervalPolls, 48);
});

Deno.test('readOptions falls back on unusable values', () => {
	const options = readOptions(
		config({
			include_highlights: 'yes please' as unknown as boolean,
			include_feed: null as unknown as boolean,
			reconcile_interval_polls: 0,
		}),
	);
	assert.equal(options.includeHighlights, true);
	assert.equal(options.includeFeed, false);
	assert.equal(options.reconcileIntervalPolls, DEFAULT_RECONCILE_POLLS);
});

Deno.test('readOptions refuses a blank token', () => {
	assert.throws(() => readOptions(config({ token: '  ' })), /token/);
});

Deno.test('parseReindex treats empty input as no request', () => {
	assert.equal(parseReindex(''), null);
	assert.equal(parseReindex('   '), null);
	assert.equal(parseReindex(undefined), null);
	assert.equal(parseReindex(42), null);
});

Deno.test('parseReindex recognises a full rebuild', () => {
	// `all` also overrides the deletion drift guard: a rebuild re-reads
	// everything anyway, so withholding deletes would only leave ghosts behind.
	assert.deepEqual(parseReindex('all'), {
		raw: 'all',
		all: true,
		ids: [],
		force: true,
	});
	assert.deepEqual(parseReindex(' ALL '), {
		raw: 'ALL',
		all: true,
		ids: [],
		force: true,
	});
	assert.deepEqual(parseReindex('*'), {
		raw: '*',
		all: true,
		ids: [],
		force: true,
	});
});

Deno.test('parseReindex reads a pasted Reader URL', () => {
	// Copying from the address bar is the normal way to name a document.
	const target = parseReindex(`https://read.readwise.io/read/${DOC_A}`);
	assert.equal(target?.all, false);
	assert.deepEqual(target?.ids, [DOC_A]);
	// Ids pasted in upper case still address the same document.
	assert.deepEqual(parseReindex(DOC_A.toUpperCase())?.ids, [DOC_A]);
});

Deno.test('parseReindex recognises the reconcile override', () => {
	const target = parseReindex('reconcile-force');
	assert.equal(target?.force, true);
	assert.deepEqual(target?.ids, []);
	assert.equal(
		parseReindex('reconcile force')?.force,
		true,
	);
	assert.equal(
		parseReindex(`reconcile-force ${DOC_A}`)?.force,
		true,
	);
	assert.equal(parseReindex(DOC_A)?.force, false);
});

const DOC_A = '01test0000000000000000000a';
const DOC_B = '01fake0000000000000000000b';

Deno.test('parseReindex keeps a de-duplicated id list', () => {
	const target = parseReindex(`${DOC_A},${DOC_B}; ${DOC_A}`);
	assert.equal(target?.all, false);
	assert.deepEqual(target?.ids, [DOC_A, DOC_B]);
});

Deno.test('parseReindex rejects something that is not a document id', () => {
	// Near-miss ids are common after copying by hand. A 25-character run is not
	// silently padded, and a longer run is not sliced into a 26-character id.
	assert.deepEqual(parseReindex(DOC_A.slice(0, 25))?.ids, []);
	// A 27-character run is someone else's identifier, not this one plus a typo.
	assert.deepEqual(parseReindex(`x${DOC_A}`)?.ids, []);
	assert.deepEqual(parseReindex(`${DOC_A}x`)?.ids, []);
});

Deno.test('parseReindex matches nothing rather than guessing', () => {
	// A typo must not silently become a rebuild.
	const target = parseReindex('refetch everything please');
	assert.equal(target?.all, false);
	assert.deepEqual(target?.ids, []);
	assert.equal(target?.raw, 'refetch everything please');
});

Deno.test('signatures change only with the fields they cover', () => {
	assert.equal(
		scopeSignature({ includeHighlights: true, includeFeed: false }),
		'highlights=true;feed=false',
	);
	assert.equal(
		scopeSignature({ includeHighlights: false, includeFeed: true }),
		'highlights=false;feed=true',
	);
	assert.equal(
		contentSignature({ fetchFullContent: true }),
		'full=true;max=8388608',
	);
	assert.equal(
		contentSignature({ fetchFullContent: false }),
		'full=false;max=8388608',
	);
	assert.notEqual(
		contentSignature({ fetchFullContent: true, maxContentBytes: 524288 }),
		contentSignature({ fetchFullContent: true, maxContentBytes: 1048576 }),
	);
});

Deno.test('contentBytes clamps the size setting', () => {
	assert.equal(contentBytes(512), 512 * 1024);
	// A stored string (the settings UI stores text) still works.
	assert.equal(contentBytes('256'), 256 * 1024);
	// Zero, garbage, and a missing value all fall back to the default.
	assert.equal(contentBytes(0), DEFAULT_MAX_CONTENT_KB * 1024);
	assert.equal(contentBytes(''), DEFAULT_MAX_CONTENT_KB * 1024);
	assert.equal(contentBytes(undefined), DEFAULT_MAX_CONTENT_KB * 1024);
	// The bounds exist so a typo cannot truncate everything or overflow Gety.
	assert.equal(contentBytes(1), MIN_CONTENT_KB * 1024);
	assert.equal(contentBytes(99999), MAX_CONTENT_KB * 1024);
});
