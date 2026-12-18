import assert from 'node:assert/strict';
import {
	createRateLimiter,
	isOfflineError,
	listPages,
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
