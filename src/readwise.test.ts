import assert from 'node:assert/strict';
import {
	createRateLimiter,
	isOfflineError,
	listPages,
	listV2Highlights,
	OfflineError,
	retryDelayMs,
} from './readwise.ts';

function responseWith(retryAfter?: string): Response {
	const headers = new Headers();
	if (retryAfter != null) headers.set('retry-after', retryAfter);
	return new Response('', { status: 429, headers });
}

Deno.test('retryDelayMs honours a delay in seconds', () => {
	assert.equal(retryDelayMs(responseWith('2'), 0, 1_000), 2_000);
});

Deno.test('retryDelayMs caps a huge Retry-After', () => {
	// A poll must not sit on the scheduler for an hour because a proxy said so.
	assert.equal(retryDelayMs(responseWith('3600'), 0, 1_000), 60_000);
});

Deno.test('retryDelayMs understands an HTTP date', () => {
	// RFC 9110 allows `Retry-After: Wed, 21 Oct 2015 07:28:00 GMT`. Reading it as
	// a number used to yield NaN and collapse to the 1s backoff, burning all
	// five attempts inside five seconds while the server was still throttling.
	const now = Date.parse('2026-10-19T00:00:00Z');
	assert.equal(
		retryDelayMs(responseWith('Mon, 19 Oct 2026 00:00:30 GMT'), 0, now),
		30_000,
	);
});

Deno.test('retryDelayMs ignores a date in the past', () => {
	const now = Date.parse('2026-10-19T00:00:00Z');
	assert.equal(
		retryDelayMs(responseWith('Sun, 18 Oct 2026 00:00:00 GMT'), 1, now),
		1_000,
	);
});

Deno.test('retryDelayMs falls back to jittered backoff without a header', () => {
	assert.equal(retryDelayMs(responseWith(), 0, 0), 500);
	assert.equal(retryDelayMs(responseWith(), 2, 0), 2_000);
	assert.equal(retryDelayMs(responseWith('nonsense'), 3, 0), 4_000);
});

Deno.test('isOfflineError recognises a dead network', () => {
	const dns = Object.assign(new TypeError('error sending request'), {
		code: 'ENOTFOUND',
	});
	assert.equal(isOfflineError(dns), true);
	// Node wraps the socket error in a cause chain; the code is on the leaf.
	assert.equal(isOfflineError(new Error('fetch failed', { cause: dns })), true);
	assert.equal(isOfflineError(new OfflineError()), true);
	assert.equal(isOfflineError(new TypeError('boom')), false);
	assert.equal(isOfflineError(null), false);
});

Deno.test('listPages gives up immediately when the network is down', async () => {
	// Five retries turn a five-second nap into a failed sync. The poll is
	// skipped instead, so the state can be resumed when the network returns.
	const original = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (() => {
		calls += 1;
		throw Object.assign(new TypeError('error sending request'), {
			code: 'ENOTFOUND',
		});
	}) as typeof fetch;
	try {
		await assert.rejects(async () => {
			for await (
				const _page of listPages('token', {}, new AbortController().signal)
			) {
				// Unreachable: the first request throws.
			}
		}, OfflineError);
		assert.equal(calls, 1);
	} finally {
		globalThis.fetch = original;
		createRateLimiter(0);
	}
});

Deno.test('isOfflineError recognises Deno connection TypeError messages', () => {
	// Deno's fetch rejects with a bare TypeError: no `.code` and no `.cause`,
	// only the reason in the message.
	const dns = new TypeError(
		'error sending request from 127.0.0.1: dns error: failed to lookup address information',
	);
	assert.equal((dns as { code?: unknown }).code, undefined);
	assert.equal(isOfflineError(dns), true);
	assert.equal(
		isOfflineError(
			new TypeError(
				'client error (Connect): Network is unreachable (os error 51)',
			),
		),
		true,
	);
	assert.equal(
		isOfflineError(new TypeError('Connection refused (os error 61)')),
		true,
	);
	assert.equal(isOfflineError(new TypeError('no route to host')), true);
	assert.equal(isOfflineError(new TypeError('host is unreachable')), true);

	// Mid-stream resets are worth retrying, not treated as a dead network.
	assert.equal(
		isOfflineError(
			new TypeError('error sending request: unexpected eof'),
		),
		false,
	);
	assert.equal(isOfflineError(new TypeError('tls handshake eof')), false);
});

Deno.test('listPages logs progress every 25 pages', async () => {
	const infos: string[] = [];
	const originalInfo = console.info;
	const originalFetch = globalThis.fetch;
	let calls = 0;
	console.info = (...args: unknown[]) => {
		infos.push(args.map((arg) => String(arg)).join(' '));
	};
	globalThis.fetch = (() => {
		calls += 1;
		return Promise.resolve(
			new Response(
				JSON.stringify({
					results: [],
					nextPageCursor: calls < 25 ? `cursor-${calls}` : null,
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
	}) as typeof fetch;
	try {
		for await (
			const _page of listPages(
				'token',
				{},
				new AbortController().signal,
				createRateLimiter(0),
			)
		) {
			// Drain the walk.
		}
		assert.equal(calls, 25);
		assert.equal(infos.length, 1);
		assert.match(infos[0], /listed 25 page/);
	} finally {
		globalThis.fetch = originalFetch;
		console.info = originalInfo;
	}
});

Deno.test('collectV2 logs progress every 25 pages', async () => {
	const infos: string[] = [];
	const originalInfo = console.info;
	const originalFetch = globalThis.fetch;
	let calls = 0;
	console.info = (...args: unknown[]) => {
		infos.push(args.map((arg) => String(arg)).join(' '));
	};
	globalThis.fetch = (() => {
		calls += 1;
		return Promise.resolve(
			new Response(
				JSON.stringify({
					results: [],
					next: calls < 25
						? `https://readwise.io/api/v2/highlights/?page=${calls + 1}`
						: null,
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
	}) as typeof fetch;
	try {
		const pull = await listV2Highlights(
			'token',
			new AbortController().signal,
			createRateLimiter(0),
		);
		assert.deepEqual(pull, { items: [], complete: true });
		assert.equal(calls, 25);
		assert.equal(infos.length, 1);
		assert.match(infos[0], /read 25 page/);
	} finally {
		globalThis.fetch = originalFetch;
		console.info = originalInfo;
	}
});
