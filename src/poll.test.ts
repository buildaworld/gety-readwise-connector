import assert from 'node:assert/strict';
import type { PollResult } from '@gety-ai/connector-sdk';
import ReadwiseReaderConnector, {
	EXTRACT_VERSION,
	type ReaderState,
} from './index.ts';
import type { ManifestConfig } from './gen/manifest.d.ts';
import { bookHighlightId } from './docs.ts';
import type { ReaderDocument } from './readwise.ts';

const LIST_URL = 'https://readwise.io/api/v3/list/';

type RuntimeConnector = {
	config: ManifestConfig;
	lastState: ReaderState | null;
	signal: AbortSignal;
	onLoad?(): void | Promise<void>;
	poll(): AsyncGenerator<PollResult, void, unknown>;
};

type Stub = {
	urls: string[];
	params: () => URL[];
	restore: () => void;
};

function jsonResponse(value: unknown): Response {
	return new Response(JSON.stringify(value), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
}

function stubFetch(handler: (url: URL) => Response | Promise<Response>): Stub {
	const original = globalThis.fetch;
	const urls: string[] = [];

	globalThis.fetch = ((input: RequestInfo | URL) => {
		const url = typeof input === 'string'
			? input
			: input instanceof URL
			? input.href
			: input.url;
		urls.push(url);
		return Promise.resolve(handler(new URL(url)));
	}) as typeof fetch;

	return {
		urls,
		params: () => urls.map((value) => new URL(value)),
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

/** Collapses retry and throttle delays so tests never wait on real timers. */
function stubTimers(): () => void {
	const original = globalThis.setTimeout;
	globalThis.setTimeout = ((handler: () => void) => {
		queueMicrotask(handler);
		return 0;
	}) as unknown as typeof setTimeout;
	return () => {
		globalThis.setTimeout = original;
	};
}

function captureWarnings(): { warnings: string[]; restore: () => void } {
	const original = console.warn;
	const warnings: string[] = [];
	console.warn = (...args: unknown[]) => {
		warnings.push(args.map((arg) => String(arg)).join(' '));
	};
	return {
		warnings,
		restore: () => {
			console.warn = original;
		},
	};
}

function baseConfig(overrides: Partial<ManifestConfig> = {}): ManifestConfig {
	return {
		token: 'test-token',
		include_highlights: true,
		fetch_full_content: true,
		include_feed: false,
		include_v2_book_highlights: false,
		max_content_kb: 512,
		reconcile_deletes: true,
		reconcile_interval_polls: 288,
		reindex: '',
		...overrides,
	};
}

function configure(
	connector: ReadwiseReaderConnector,
	config: ManifestConfig,
	state: ReaderState | null = null,
): RuntimeConnector {
	const runtime = connector as unknown as RuntimeConnector;
	runtime.config = config;
	runtime.lastState = state;
	runtime.signal = new AbortController().signal;
	return runtime;
}

async function collect(runtime: RuntimeConnector): Promise<PollResult[]> {
	const results: PollResult[] = [];
	for await (const result of runtime.poll()) {
		results.push(result);
	}
	return results;
}

function stateOf(result: PollResult | undefined): ReaderState {
	return (result?.state ?? {}) as ReaderState;
}

function updatesOf(results: PollResult[]) {
	return results.flatMap((result) => result.updates);
}

/**
 * The watermark is the moment the pass began, not the newest document it saw:
 * a document updated mid-pass can sit behind the pagination cursor, so only a
 * start-based watermark re-reads it.
 */
function assertFreshCursor(cursor: string | null | undefined): void {
	assert.equal(typeof cursor, 'string');
	const at = Date.parse(cursor as string);
	assert.ok(
		Number.isFinite(at),
		`cursor is not a timestamp: ${String(cursor)}`,
	);
	const age = Date.now() - at;
	assert.ok(age >= 0 && age < 60_000, `cursor is ${age}ms away from now`);
}

function articleDoc(
	overrides: Partial<ReaderDocument> = {},
): ReaderDocument {
	return {
		id: 'doc-1',
		title: 'An Article',
		author: 'Ada Lovelace',
		category: 'article',
		location: 'later',
		source_url: 'https://example.com/article',
		created_at: '2026-01-01T00:00:00+00:00',
		updated_at: '2026-02-01T00:00:00+00:00',
		html_content: '<p>Body text</p>',
		tags: { research: {} },
		word_count: 1200,
		...overrides,
	};
}

function highlightDoc(
	overrides: Partial<ReaderDocument> = {},
): ReaderDocument {
	return {
		id: 'hl-1',
		title: 'A Highlight',
		category: 'highlight',
		location: 'later',
		parent_id: 'doc-1',
		notes: 'My note',
		created_at: '2026-01-01T00:00:00+00:00',
		updated_at: '2026-02-02T00:00:00+00:00',
		...overrides,
	};
}

const REINDEX_ID = '01test0000000000000000000a';

const SCOPE = 'highlights=true;feed=false';
const CONTENT = 'full=true;max=524288';

Deno.test('first poll walks the library and commits a watermark at the end', async () => {
	const timers = stubTimers();
	const stub = stubFetch((url) =>
		url.searchParams.get('pageCursor') == null
			? jsonResponse({
				count: 2,
				nextPageCursor: 'page-2',
				results: [articleDoc()],
			})
			: jsonResponse({
				count: 2,
				nextPageCursor: null,
				results: [highlightDoc()],
			})
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig());
		const results = await collect(runtime);

		// One page per request, then the commit that stores the watermark.
		assert.equal(results.length, 3);
		const [first, second] = stub.params();
		assert.equal(first.origin + first.pathname, LIST_URL);
		assert.equal(first.searchParams.has('updatedAfter'), false);
		assert.equal(first.searchParams.has('pageCursor'), false);
		assert.equal(first.searchParams.get('withHtmlContent'), 'true');
		assert.equal(first.searchParams.get('limit'), '100');
		assert.equal(second.searchParams.get('pageCursor'), 'page-2');

		const firstUpdate = results[0].updates[0];
		assert.equal(firstUpdate.kind, 'upsert');
		if (firstUpdate.kind !== 'upsert') throw new Error('unreachable');
		assert.equal(firstUpdate.doc.id, 'doc-1');
		assert.equal(firstUpdate.doc.content, 'Body text');
		assert.equal(firstUpdate.doc.content_format, 'markdown');

		// Page results carry updates only: the whole id list is not rewritten into
		// SQLite once per page, and the watermark cannot move before the pass ends.
		assert.equal(results[0].state, undefined);

		// The highlight arrives on page 2 but is written after the article, with
		// the parent title the walk has just learned.
		const child = results[1].updates[0];
		assert.equal(child.kind, 'upsert');
		if (child.kind !== 'upsert') throw new Error('unreachable');
		assert.equal(child.doc.id, 'hl-1');
		assert.equal(
			(child.doc.metadata as Record<string, unknown> | undefined)
				?.parent_title,
			'An Article',
		);

		const finalState = stateOf(results.at(-1));
		assertFreshCursor(finalState.cursor);
		assert.deepEqual([...(finalState.ids ?? [])].sort(), ['doc-1', 'hl-1']);
		assert.equal(finalState.scope, SCOPE);
		assert.equal(finalState.content, CONTENT);
		assert.equal(finalState.pollsSinceReconcile, 1);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('later polls read a delta with a safety overlap', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ count: 0, nextPageCursor: null, results: [] })
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			ids: ['doc-1'],
			pollsSinceReconcile: 1,
		});
		const results = await collect(runtime);

		const [request] = stub.params();
		assert.equal(
			request.searchParams.get('updatedAfter'),
			'2026-02-01T23:55:00.000Z',
		);

		// Nothing changed, but the watermark still advances to this pass.
		assert.equal(results[0].updates.length, 0);
		const cursor = stateOf(results[0]).cursor;
		assert.ok(
			Date.parse(cursor as string) > Date.parse('2026-02-02T00:00:00.000Z'),
			'the watermark should move forward, not backwards',
		);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('RSS feed items are skipped unless include_feed is on', async () => {
	const timers = stubTimers();
	const feed = articleDoc({ id: 'feed-1', location: 'feed' });
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc(), feed], nextPageCursor: null })
	);

	try {
		const skipped = configure(new ReadwiseReaderConnector(), baseConfig());
		const skippedResults = await collect(skipped);
		assert.equal(updatesOf(skippedResults).length, 1);
		assert.deepEqual(stateOf(skippedResults.at(-1)).ids, ['doc-1']);

		const included = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ include_feed: true }),
		);
		const includedResults = await collect(included);
		assert.equal(updatesOf(includedResults).length, 2);
		assert.deepEqual(
			[...(stateOf(includedResults.at(-1)).ids ?? [])].sort(),
			['doc-1', 'feed-1'],
		);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('highlights and notes are skipped unless include_highlights is on', async () => {
	const timers = stubTimers();
	const note = highlightDoc({ id: 'note-1', category: 'note' });
	const stub = stubFetch(() =>
		jsonResponse({
			results: [articleDoc(), highlightDoc(), note],
			nextPageCursor: null,
		})
	);

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ include_highlights: false }),
		);
		const results = await collect(runtime);

		assert.equal(updatesOf(results).length, 1);
		assert.deepEqual(stateOf(results.at(-1)).ids, ['doc-1']);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('reconcile deletes documents the library no longer contains', async () => {
	const timers = stubTimers();
	const stub = stubFetch((url) => {
		// The delta pass finds nothing new; the reconcile pass sees one document.
		if (url.searchParams.has('updatedAfter')) {
			return jsonResponse({ results: [], nextPageCursor: null });
		}
		return jsonResponse({ results: [articleDoc()], nextPageCursor: null });
	});

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reconcile_interval_polls: 24 }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				ids: ['doc-1', 'gone-1'],
				pollsSinceReconcile: 23,
			},
		);
		const results = await collect(runtime);

		const [delta, reconcile] = stub.params();
		assert.equal(delta.searchParams.has('updatedAfter'), true);
		assert.equal(reconcile.searchParams.has('updatedAfter'), false);
		assert.equal(reconcile.searchParams.has('withHtmlContent'), false);

		const deletes = updatesOf(results).filter((update) =>
			update.kind === 'delete'
		);
		assert.deepEqual(deletes, [{ kind: 'delete', id: 'gone-1' }]);

		const final = results.at(-1);
		assert.equal(stateOf(final).pollsSinceReconcile, 0);
		assert.deepEqual(stateOf(final).ids, ['doc-1']);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('reconcile refuses to delete when the enumeration looks truncated', async () => {
	const timers = stubTimers();
	const warnings = captureWarnings();
	const ids = Array.from({ length: 40 }, (_, index) => `doc-${index}`);
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reconcile_interval_polls: 24 }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				ids,
				pollsSinceReconcile: 23,
			},
		);
		const results = await collect(runtime);

		const final = results.at(-1);
		assert.equal(final?.updates.length, 0);
		assert.deepEqual([...(stateOf(final).ids ?? [])].sort(), [...ids].sort());
		// The check backs off to the next scheduled cycle instead of re-walking the
		// library on every poll, and remembers that it has seen this once.
		assert.equal(stateOf(final).pollsSinceReconcile, 0);
		assert.equal(stateOf(final).collapses, 1);
		assert.equal(warnings.warnings.length, 1);
		assert.match(warnings.warnings[0], /withholding 39 deletion\(s\)/);
		assert.match(warnings.warnings[0], /attempt 1 of 3/);
		assert.match(warnings.warnings[0], /reconcile-force/);
	} finally {
		stub.restore();
		timers();
		warnings.restore();
	}
});

Deno.test('a rejected token produces an actionable error', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		new Response(JSON.stringify({ detail: 'Invalid token.' }), {
			status: 401,
		})
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig());
		await assert.rejects(
			() => collect(runtime),
			/HTTP 401.*'token' \(Access Token\) field/s,
		);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a scope change deletes the old index and rebuilds from full', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: 'highlights=false;feed=false;books=false',
			content: CONTENT,
			ids: ['doc-1', 'hl-1'],
			pollsSinceReconcile: 5,
		});
		const results = await collect(runtime);

		assert.deepEqual(results[0].updates, [
			{ kind: 'delete', id: 'doc-1' },
			{ kind: 'delete', id: 'hl-1' },
		]);
		assert.deepEqual(stateOf(results[0]).ids, []);
		assert.equal(stateOf(results[0]).cursor, null);

		// The rebuild is a full pass: no updatedAfter on the list request.
		assert.equal(stub.params()[0].searchParams.has('updatedAfter'), false);
		const final = results.at(-1);
		assert.deepEqual(stateOf(final).ids, ['doc-1']);
		assertFreshCursor(stateOf(final).cursor);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('an extraction version bump rebuilds the unchanged library', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			// An older extraction: Reader's timestamps did not move, but the text
			// this build derives would differ, so the stale copies have to go.
			extract: '1',
			ids: ['doc-1', 'hl-1'],
			pollsSinceReconcile: 5,
		});
		const results = await collect(runtime);

		assert.deepEqual(results[0].updates, [
			{ kind: 'delete', id: 'doc-1' },
			{ kind: 'delete', id: 'hl-1' },
		]);
		assert.equal(stub.params()[0].searchParams.has('updatedAfter'), false);
		const final = results.at(-1);
		assert.deepEqual(stateOf(final).ids, ['doc-1']);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('turning full text on rebuilds, because timestamps cannot move', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: 'full=false',
			ids: ['doc-1'],
			pollsSinceReconcile: 1,
		});
		const results = await collect(runtime);

		// Gety only re-writes a document whose update time moved, so the old copy
		// has to be deleted before the now-full-text version can land.
		assert.deepEqual(results[0].updates, [{ kind: 'delete', id: 'doc-1' }]);
		assert.equal(stub.params()[0].searchParams.has('updatedAfter'), false);
		assert.equal(
			updatesOf(results).some((update) =>
				update.kind === 'upsert' && update.doc.id === 'doc-1'
			),
			true,
		);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a reindex request refreshes exactly the documents it names', async () => {
	const timers = stubTimers();
	const stub = stubFetch((url) => {
		if (url.searchParams.has('id')) {
			return jsonResponse({
				results: [articleDoc({ id: REINDEX_ID, title: 'Re-read me' })],
				nextPageCursor: null,
			});
		}
		return jsonResponse({ results: [], nextPageCursor: null });
	});

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reindex: REINDEX_ID }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: [REINDEX_ID, 'doc-2'],
				pollsSinceReconcile: 1,
			},
		);
		const results = await collect(runtime);

		const byId = stub.params().find((url) => url.searchParams.has('id'));
		assert.equal(byId?.searchParams.get('id'), REINDEX_ID);

		// One plain upsert: Gety applies it without a delete, and deleting a
		// document would take its children (the highlight's notes) with it.
		const updates = updatesOf(results);
		assert.equal(updates.length, 1);
		assert.equal(updates[0]?.kind, 'upsert');
		if (updates[0]?.kind !== 'upsert') throw new Error('unreachable');
		assert.equal(updates[0].doc.title, 'Re-read me');

		// Other documents are untouched.
		assert.equal(
			updates.some((update) =>
				update.kind === 'delete' && update.id === 'doc-2'
			),
			false,
		);
		assert.equal(stateOf(results.at(-1)).lastReindex, REINDEX_ID);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('the same reindex request only runs once', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ results: [], nextPageCursor: null })
	);

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reindex: REINDEX_ID }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: [REINDEX_ID],
				pollsSinceReconcile: 1,
				// The request is remembered once it has been acted on.
				lastReindex: REINDEX_ID,
			},
		);
		const results = await collect(runtime);

		assert.equal(stub.urls.length, 1);
		assert.equal(stub.params()[0].searchParams.has('id'), false);
		assert.equal(updatesOf(results).length, 0);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('clearing the reindex field lets the same request run again', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ results: [], nextPageCursor: null })
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			extract: String(EXTRACT_VERSION),
			ids: [REINDEX_ID],
			pollsSinceReconcile: 1,
			// A request that already ran, with the field since emptied.
			lastReindex: REINDEX_ID,
		});
		const results = await collect(runtime);

		assert.equal(stateOf(results.at(-1)).lastReindex ?? null, null);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('reindex all drops the index and walks the library again', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reindex: 'all' }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: ['doc-1', 'hl-1'],
				pollsSinceReconcile: 1,
			},
		);
		const results = await collect(runtime);

		assert.deepEqual(results[0].updates, [
			{ kind: 'delete', id: 'doc-1' },
			{ kind: 'delete', id: 'hl-1' },
		]);
		assert.equal(stub.params()[0].searchParams.has('updatedAfter'), false);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('onLoad rejects a missing token before any request', async () => {
	const runtime = configure(
		new ReadwiseReaderConnector(),
		baseConfig({ token: '   ' }),
	);
	await assert.rejects(
		async () => {
			await runtime.onLoad?.();
		},
		/config field 'token' \(Access Token\) is required/,
	);
});

Deno.test('reconcile applies its deletions once the collapse is confirmed', async () => {
	const timers = stubTimers();
	const warnings = captureWarnings();
	const ids = Array.from({ length: 40 }, (_, index) => `doc-${index}`);
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reconcile_interval_polls: 24 }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				ids,
				pollsSinceReconcile: 23,
				// Two previous walks saw the same shrunken library, so this is a real
				// mass deletion and the guard steps aside.
				collapses: 2,
			},
		);
		const results = await collect(runtime);

		const deletes = updatesOf(results).filter((update) =>
			update.kind === 'delete'
		);
		assert.equal(deletes.length, 39);
		assert.equal(stateOf(results.at(-1)).collapses, 0);
		assert.equal(warnings.warnings.length, 0);
	} finally {
		stub.restore();
		timers();
		warnings.restore();
	}
});

Deno.test('reconcile-force applies the deletions the guard withheld', async () => {
	const timers = stubTimers();
	const ids = Array.from({ length: 40 }, (_, index) => `doc-${index}`);
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reindex: 'reconcile-force' }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				ids,
				pollsSinceReconcile: 23,
			},
		);
		const results = await collect(runtime);

		const deletes = updatesOf(results).filter((update) =>
			update.kind === 'delete'
		);
		assert.equal(deletes.length, 39);
		assert.equal(stateOf(results.at(-1)).collapses, 0);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a walk cut off by the page limit keeps its watermark and a resume cursor', async () => {
	const timers = stubTimers();
	const warnings = captureWarnings();
	let page = 0;
	const stub = stubFetch(() =>
		jsonResponse({
			results: [],
			nextPageCursor: `page-${page++}`,
		})
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig());
		const results = await collect(runtime);

		assert.equal(results.length, 1);
		const final = stateOf(results[0]);
		// No watermark: the tail of the library was never read.
		assert.equal(final.cursor, null);
		assert.equal(typeof final.resumeCursor, 'string');
		assert.equal(warnings.warnings.length, 1);
		assert.match(warnings.warnings[0], /stopped after 1000 page\(s\)/);
		assert.match(warnings.warnings[0], /page_limit/);
	} finally {
		stub.restore();
		timers();
		warnings.restore();
	}
});

Deno.test('a resumed walk continues from the saved page cursor', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: null,
			resumeCursor: 'page-42',
			scope: SCOPE,
			content: CONTENT,
			ids: [],
			pollsSinceReconcile: 0,
		});
		const results = await collect(runtime);

		const [first] = stub.params();
		assert.equal(first.searchParams.get('pageCursor'), 'page-42');
		assert.equal(first.searchParams.has('updatedAfter'), false);
		const final = stateOf(results.at(-1));
		assertFreshCursor(final.cursor);
		assert.equal(final.resumeCursor, null);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a reindex request survives one document failing', async () => {
	const timers = stubTimers();
	const warnings = captureWarnings();
	const stub = stubFetch((url) => {
		if (url.searchParams.get('id') === REINDEX_ID) {
			return new Response('boom', { status: 500 });
		}
		return jsonResponse({ results: [], nextPageCursor: null });
	});

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reindex: REINDEX_ID }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				ids: [REINDEX_ID],
				pollsSinceReconcile: 0,
			},
		);
		const results = await collect(runtime);

		// The failure is logged and skipped: one broken document must not stop the
		// rest of the library from syncing, nor be retried forever.
		assert.match(warnings.warnings[0] ?? '', /could not re-read document/);
		assert.equal(stateOf(results.at(-1)).lastReindex, REINDEX_ID);
	} finally {
		stub.restore();
		timers();
		warnings.restore();
	}
});

Deno.test('reconcile-force runs the check even when it is not due', async () => {
	const timers = stubTimers();
	const ids = Array.from({ length: 40 }, (_, index) => `doc-${index}`);
	const stub = stubFetch(() =>
		jsonResponse({ results: [articleDoc()], nextPageCursor: null })
	);

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reindex: 'reconcile-force' }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				ids,
				// One poll in, nowhere near the interval: the request itself has to
				// make the check happen, or it would be consumed with no effect.
				pollsSinceReconcile: 1,
			},
		);
		const results = await collect(runtime);

		const deletes = updatesOf(results).filter((update) =>
			update.kind === 'delete'
		);
		assert.equal(deletes.length, 39);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a highlight seen before its parent gets the parent title later', async () => {
	const timers = stubTimers();
	const stub = stubFetch((url) =>
		url.searchParams.get('pageCursor') == null
			? jsonResponse({
				results: [highlightDoc({ id: 'hl-1', parent_id: 'doc-1' })],
				nextPageCursor: 'page-2',
			})
			: jsonResponse({
				results: [articleDoc({ id: 'doc-1', title: 'The Parent Article' })],
				nextPageCursor: null,
			})
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig());
		const results = await collect(runtime);

		// Reader returns pages newest first, so a highlight can arrive before the
		// article it came from. It is held back until the walk ends and written
		// once, after its parent — never deleted first, because a delete in Gety
		// cascades to the deleted document's own children.
		const updates = updatesOf(results);
		const index = updates.findIndex((update) =>
			update.kind === 'upsert' && update.doc.id === 'hl-1' &&
			(update.doc.metadata as Record<string, unknown> | undefined)
					?.parent_title === 'The Parent Article'
		);
		assert.ok(index > 0, 'corrected highlight upsert was not emitted');
		const before = updates[index - 1];
		assert.equal(before.kind, 'upsert');
		if (before.kind !== 'upsert') throw new Error('unreachable');
		assert.equal(before.doc.id, 'doc-1');
		assert.equal(
			updates.filter((update) => update.kind === 'delete').length,
			0,
		);

		const state = stateOf(results.at(-1));
		assert.equal(state.titles?.['doc-1'], 'The Parent Article');
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a note is written after its highlight, without a delete', async () => {
	const timers = stubTimers();
	// Reader returns the note first: it is newer than the highlight it belongs to.
	const stub = stubFetch(() =>
		jsonResponse({
			results: [
				highlightDoc({
					id: 'hl-1',
					parent_id: 'doc-1',
					category: 'note',
					notes: 'My comment',
				}),
				highlightDoc({ id: 'hl-2', parent_id: 'doc-1' }),
			],
			nextPageCursor: null,
		})
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			extract: String(EXTRACT_VERSION),
			ids: ['doc-1', 'hl-1', 'hl-2'],
			titles: { 'doc-1': 'The Parent Article' },
			pollsSinceReconcile: 0,
		});
		const results = await collect(runtime);

		const updates = updatesOf(results);
		// Deleting a highlight also deletes the notes hanging off it, so a child
		// is never re-written by delete + upsert.
		assert.equal(
			updates.filter((update) => update.kind === 'delete').length,
			0,
		);
		const ids = updates.flatMap((update) =>
			update.kind === 'upsert' ? [update.doc.id] : []
		);
		assert.deepEqual(ids.sort(), ['hl-1', 'hl-2']);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a delta pass reuses the stored parent title', async () => {
	const timers = stubTimers();
	const stub = stubFetch(() =>
		jsonResponse({
			results: [highlightDoc({ id: 'hl-1', parent_id: 'doc-1' })],
			nextPageCursor: null,
		})
	);

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			extract: String(EXTRACT_VERSION),
			ids: ['doc-1', 'hl-1'],
			titles: { 'doc-1': 'Stored Title' },
			pollsSinceReconcile: 0,
		});
		const results = await collect(runtime);

		// A delta pass returns the highlight alone, so Reader is never asked for
		// its parent: the title comes from the state.
		const upsert = updatesOf(results).find((update) =>
			update.kind === 'upsert' && update.doc.id === 'hl-1'
		);
		if (upsert?.kind !== 'upsert') {
			throw new Error('the highlight was not upserted');
		}
		assert.equal(
			(upsert.doc.metadata as Record<string, unknown> | undefined)
				?.parent_title,
			'Stored Title',
		);
		assert.equal(stub.urls.length, 1);
	} finally {
		stub.restore();
		timers();
	}
});

const READER_ULID = '01test0000000000000000000a';

Deno.test('book highlights are indexed and Reader copies are not duplicated', async () => {
	const timers = stubTimers();
	const stub = stubFetch((url) => {
		if (url.pathname.startsWith('/api/v2/books/')) {
			return jsonResponse({
				results: [{
					id: 7,
					title: 'The Example Book',
					author: 'Alex Example',
					category: 'books',
					source: 'kindle',
				}],
				next: null,
			});
		}
		if (url.pathname.startsWith('/api/v2/highlights/')) {
			return jsonResponse({
				results: [
					{
						id: 101,
						text: 'Example highlight text',
						book_id: 7,
						url: 'https://readwise.io/open/101',
						highlighted_at: '2026-01-02T03:04:05Z',
						updated: '2026-01-02T03:04:05Z',
					},
					{
						// The same highlight Reader already serves: its URL carries the
						// Reader document id.
						id: 102,
						text: 'Already in Reader',
						book_id: 7,
						url: `https://read.readwise.io/read/${READER_ULID}`,
					},
				],
				next: null,
			});
		}
		return jsonResponse({
			results: [articleDoc({ id: READER_ULID })],
			nextPageCursor: null,
		});
	});

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ include_v2_book_highlights: true }),
		);
		const results = await collect(runtime);
		const upserts = updatesOf(results).filter((update) =>
			update.kind === 'upsert'
		);

		const book = upserts.find((update) =>
			update.kind === 'upsert' && update.doc.id === bookHighlightId(101)
		);
		if (book?.kind !== 'upsert') {
			throw new Error('the book highlight was not indexed');
		}
		assert.equal(book.doc.doc_type, 'readwise_reader:book_highlight');
		assert.equal(
			book.doc.content,
			'Example highlight text\n\n— **Alex Example**, *The Example Book*',
		);
		assert.equal(book.doc.content_format, 'plaintext');
		assert.equal(
			(book.doc.metadata as Record<string, unknown>).parent_title,
			'The Example Book',
		);

		const readerCopy = upserts.find((update) =>
			update.kind === 'upsert' &&
			String(
					(update.doc.metadata as Record<string, unknown> | undefined)
						?.readwise_id,
				) === '102'
		);
		assert.equal(readerCopy, undefined);

		const state = stateOf(results.at(-1));
		assert.deepEqual(state.v2ids, [bookHighlightId(101)]);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a vanished book highlight is deleted on the next poll', async () => {
	const timers = stubTimers();
	const gone = bookHighlightId(999);
	const stub = stubFetch((url) => {
		if (url.pathname.startsWith('/api/v2/books/')) {
			return jsonResponse({ results: [], next: null });
		}
		if (url.pathname.startsWith('/api/v2/highlights/')) {
			return jsonResponse({ results: [], next: null });
		}
		return jsonResponse({ results: [], nextPageCursor: null });
	});

	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ include_v2_book_highlights: true }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: [],
				v2ids: [gone],
				pollsSinceReconcile: 0,
			},
		);
		const results = await collect(runtime);
		const deletes = updatesOf(results).filter((update) =>
			update.kind === 'delete'
		);
		assert.deepEqual(deletes.map((update) => update.id), [gone]);
		assert.deepEqual(stateOf(results.at(-1)).v2ids, []);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('an offline poll is skipped instead of failing', async () => {
	// A closed lid is not a broken connector: the sync is deferred, the state is
	// left untouched, and Gety does not show a failed run in the log.
	const original = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (() => {
		calls += 1;
		throw Object.assign(new TypeError('error sending request'), {
			code: 'EHOSTUNREACH',
		});
	}) as typeof fetch;

	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			ids: ['doc-1'],
		});
		const results = await collect(runtime);

		assert.equal(results.length, 0);
		assert.equal(calls, 1);
	} finally {
		globalThis.fetch = original;
	}
});

Deno.test('turning book highlights off deletes v2 ids without rebuilding the v3 library', async () => {
	const timers = stubTimers();
	const gone = [bookHighlightId(65), bookHighlightId(66)];
	const stub = stubFetch((url) => {
		if (url.pathname.startsWith('/api/v2/')) {
			throw new Error('classic API should not be called');
		}
		return jsonResponse({ results: [], nextPageCursor: null });
	});
	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ include_v2_book_highlights: false }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: ['doc-1'],
				v2ids: gone,
				pollsSinceReconcile: 1,
			},
		);
		const results = await collect(runtime);

		assert.deepEqual(updatesOf(results), [
			{ kind: 'delete', id: gone[0] },
			{ kind: 'delete', id: gone[1] },
		]);
		const [list] = stub.params();
		assert.equal(list.searchParams.has('updatedAfter'), true);
		const final = stateOf(results.at(-1));
		assert.deepEqual(final.v2ids, []);
		assert.deepEqual(final.ids, ['doc-1']);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a max_content_kb change rebuilds and deletes classic book highlights too', async () => {
	const timers = stubTimers();
	const gone = bookHighlightId(65);
	const stub = stubFetch(() =>
		jsonResponse({
			results: [articleDoc({ author: undefined })],
			nextPageCursor: null,
		})
	);
	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ max_content_kb: 1024 }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				// The old cap was 512 KB; moving it must force a rebuild.
				content: 'full=true;max=524288',
				extract: String(EXTRACT_VERSION),
				ids: ['doc-1'],
				v2ids: [gone],
				authors: { 'doc-1': 'Stale Author', 'doc-old': 'Old Author' },
				titles: { 'doc-1': 'Old Title', 'doc-old': 'Old' },
			},
		);
		const results = await collect(runtime);

		assert.deepEqual(results[0].updates, [
			{ kind: 'delete', id: 'doc-1' },
			{ kind: 'delete', id: gone },
		]);
		assert.equal(stub.params()[0].searchParams.has('updatedAfter'), false);
		const final = stateOf(results.at(-1));
		assert.deepEqual(final.v2ids, []);
		assert.deepEqual(final.authors, {});
		assert.deepEqual(final.titles, { 'doc-1': 'An Article' });
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('an unfinished reconcile enumeration never deletes documents', async () => {
	const timers = stubTimers();
	const warnings = captureWarnings();
	const stub = stubFetch((url) => {
		if (url.searchParams.has('updatedAfter')) {
			return jsonResponse({ results: [], nextPageCursor: null });
		}
		if (url.searchParams.get('pageCursor') == null) {
			return jsonResponse({
				results: [articleDoc({ id: 'doc-1' })],
				nextPageCursor: 'loop-cursor',
			});
		}
		return jsonResponse({ results: [], nextPageCursor: 'loop-cursor' });
	});
	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			extract: String(EXTRACT_VERSION),
			ids: ['doc-1', 'doc-2'],
			pollsSinceReconcile: 288,
		});
		const results = await collect(runtime);

		assert.deepEqual(
			updatesOf(results).filter((update) => update.kind === 'delete'),
			[],
		);
		assert.equal(
			warnings.warnings.some((line) => /enumeration stopped early/.test(line)),
			true,
		);
		assert.equal(
			warnings.warnings.some((line) => /full check did not finish/.test(line)),
			true,
		);
		const final = stateOf(results.at(-1));
		assert.deepEqual([...(final.ids ?? [])].sort(), ['doc-1', 'doc-2']);
		assert.equal(final.pollsSinceReconcile, 0);
	} finally {
		warnings.restore();
		stub.restore();
		timers();
	}
});

Deno.test('book-highlight drift guard counts separately from the Reader walk', async () => {
	const timers = stubTimers();
	const warnings = captureWarnings();
	const v2ids = Array.from({ length: 20 }, (_, i) => bookHighlightId(1000 + i));
	const stub = stubFetch((url) => {
		if (url.pathname.startsWith('/api/v2/books/')) {
			return jsonResponse({ results: [], next: null });
		}
		if (url.pathname.startsWith('/api/v2/highlights/')) {
			return jsonResponse({
				results: [{ id: 1000, text: 'Kept highlight', book_id: 7 }],
				next: null,
			});
		}
		return jsonResponse({ results: [], nextPageCursor: null });
	});
	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ include_v2_book_highlights: true }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: [],
				v2ids,
				collapses: 2,
				v2Collapses: 0,
				pollsSinceReconcile: 1,
			},
		);
		const results = await collect(runtime);

		assert.equal(
			updatesOf(results).some((update) =>
				update.kind === 'delete' && update.id.startsWith('RW2')
			),
			false,
		);
		const final = stateOf(results.at(-1));
		assert.equal(final.v2Collapses, 1);
		assert.equal(final.collapses, 2);
		assert.deepEqual(final.v2ids, [v2ids[0]]);
		assert.equal(
			warnings.warnings.some((line) =>
				/book highlights: saw only 1 of 20/.test(line)
			),
			true,
		);
	} finally {
		warnings.restore();
		stub.restore();
		timers();
	}
});

Deno.test('reconcile-force applies book-highlight deletions withheld by the guard', async () => {
	const timers = stubTimers();
	const warnings = captureWarnings();
	const v2ids = Array.from({ length: 20 }, (_, i) => bookHighlightId(1000 + i));
	const missing = v2ids.slice(1);
	const stub = stubFetch((url) => {
		if (url.pathname.startsWith('/api/v2/books/')) {
			return jsonResponse({ results: [], next: null });
		}
		if (url.pathname.startsWith('/api/v2/highlights/')) {
			return jsonResponse({
				results: [{ id: 1000, text: 'Kept highlight', book_id: 7 }],
				next: null,
			});
		}
		return jsonResponse({ results: [], nextPageCursor: null });
	});
	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({
				include_v2_book_highlights: true,
				reindex: 'reconcile-force',
			}),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: [],
				v2ids,
				v2Collapses: 0,
				pollsSinceReconcile: 1,
			},
		);
		const results = await collect(runtime);

		const deletes = updatesOf(results)
			.filter((update) => update.kind === 'delete')
			.map((update) => update.kind === 'delete' ? update.id : '');
		assert.deepEqual(deletes.sort(), [...missing].sort());
		const final = stateOf(results.at(-1));
		assert.equal(final.v2Collapses, 0);
		assert.deepEqual(final.v2ids, [v2ids[0]]);
	} finally {
		warnings.restore();
		stub.restore();
		timers();
	}
});

Deno.test('reindexing one document refreshes its cached title and author', async () => {
	const timers = stubTimers();
	const stub = stubFetch((url) => {
		if (url.searchParams.has('id')) {
			return jsonResponse({
				results: [articleDoc({
					id: REINDEX_ID,
					title: 'Fresh Title',
					author: 'Fresh Author',
				})],
				nextPageCursor: null,
			});
		}
		return jsonResponse({ results: [], nextPageCursor: null });
	});
	try {
		const runtime = configure(
			new ReadwiseReaderConnector(),
			baseConfig({ reindex: REINDEX_ID }),
			{
				cursor: '2026-02-02T00:00:00.000Z',
				scope: SCOPE,
				content: CONTENT,
				extract: String(EXTRACT_VERSION),
				ids: [REINDEX_ID],
				titles: { [REINDEX_ID]: 'Old Title' },
				authors: { [REINDEX_ID]: 'Old Author' },
				pollsSinceReconcile: 1,
			},
		);
		const results = await collect(runtime);

		const final = stateOf(results.at(-1));
		assert.equal(final.titles?.[REINDEX_ID], 'Fresh Title');
		assert.equal(final.authors?.[REINDEX_ID], 'Fresh Author');
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('more than 2000 highlights keep their parent title when the parent comes later', async () => {
	const timers = stubTimers();
	const count = 2_100;
	const highlights = Array.from(
		{ length: count },
		(_, i) =>
			highlightDoc({
				id: `hl-${String(i).padStart(4, '0')}`,
				parent_id: 'doc-1',
			}),
	);
	const stub = stubFetch((url) => {
		if (url.searchParams.get('pageCursor') == null) {
			return jsonResponse({ results: highlights, nextPageCursor: 'next' });
		}
		return jsonResponse({
			results: [articleDoc({ id: 'doc-1' })],
			nextPageCursor: null,
		});
	});
	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig());
		const results = await collect(runtime);

		const first = updatesOf(results).find((update) =>
			update.kind === 'upsert' && update.doc.id === 'hl-0000'
		);
		assert.ok(first && first.kind === 'upsert');
		assert.equal(
			(first.doc.metadata as Record<string, unknown>).parent_title,
			'An Article',
		);
	} finally {
		stub.restore();
		timers();
	}
});

Deno.test('a Deno-style offline TypeError skips the poll', async () => {
	const original = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (() => {
		calls += 1;
		throw new TypeError(
			'error sending request from 127.0.0.1: dns error: failed to lookup address information: nodename nor servname provided',
		);
	}) as typeof fetch;
	try {
		const runtime = configure(new ReadwiseReaderConnector(), baseConfig(), {
			cursor: '2026-02-02T00:00:00.000Z',
			scope: SCOPE,
			content: CONTENT,
			extract: String(EXTRACT_VERSION),
			ids: ['doc-1'],
		});
		const results = await collect(runtime);

		assert.equal(results.length, 0);
		assert.equal(calls, 1);
	} finally {
		globalThis.fetch = original;
	}
});

Deno.test('extractor version covers the self-closing noise fix', () => {
	assert.equal(EXTRACT_VERSION, 7);
});
