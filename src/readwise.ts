/**
 * Thin client for the Readwise Reader API (v3).
 *
 * Only the document list endpoint is used: the connector reads the library and
 * never writes to it. Docs: https://readwise.io/reader_api
 */

export const API_BASE = 'https://readwise.io/api/v3';

/**
 * The classic Readwise API, which also holds the highlights imported from
 * Kindle, Apple Books, and paper books. Reader's own highlights are served by
 * `API_BASE` and appear in the v2 endpoint too, so they are de-duplicated.
 */
export const V2_BASE = 'https://readwise.io/api/v2';

/** Defensive cap: v2 pages hold 1000 items, and 100 pages is 100k highlights. */
export const MAX_V2_PAGES = 100;
export const ACCESS_TOKEN_URL = 'https://readwise.io/access_token';
/** Canonical, location-independent Reader URL for a document id. */
export const READER_READ_URL = 'https://read.readwise.io/read';

/** Reader caps `limit` at 100. */
export const DEFAULT_LIMIT = 100;

/**
 * Readwise allows 20 requests per minute per token on the list endpoint. 3.2s
 * between requests keeps the connector near 18/min, which leaves headroom for
 * the retry path and for the desktop app doing its own Reader traffic.
 */
export const DEFAULT_MIN_GAP_MS = 3_200;

/**
 * A request without a deadline can hang forever behind a broken proxy: the
 * socket stays open, nothing is sent, and the poll never finishes, errors, or
 * commits state. Every request therefore carries a timeout.
 */
const API_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 5;

/** A document as returned by `GET /api/v3/list/`. Only used fields are typed. */
export type ReaderDocument = {
	id?: string | null;
	url?: string | null;
	source_url?: string | null;
	title?: string | null;
	author?: string | null;
	source?: string | null;
	category?: string | null;
	location?: string | null;
	tags?: unknown;
	site_name?: string | null;
	word_count?: number | null;
	reading_time?: string | null;
	listening_time?: string | null;
	created_at?: string | null;
	updated_at?: string | null;
	notes?: string | null;
	published_date?: string | null;
	summary?: string | null;
	image_url?: string | null;
	parent_id?: string | null;
	reading_progress?: number | null;
	saved_at?: string | null;
	last_moved_at?: string | null;
	/** Present only when the request passed `withHtmlContent=true`. */
	html_content?: string | null;
	/**
	 * A highlight's passage. Documented for neither the list endpoint nor the
	 * base schema, so treat it as a bonus: when Reader includes it, it is the
	 * highest-fidelity source for a highlight, and when it does not, the
	 * connector has to fall back to notes alone.
	 */
	content?: string | null;
	/** Plain-text spelling of the same passage some API versions use. */
	text?: string | null;
	/** `<start>,<end>` pair of serialised DOM positions inside the parent. */
	highlight_location?: unknown;
	/** Character offset of the highlight inside the parent's plain text. */
	highlight_offset?: number | null;
};

export type ListPage = {
	count?: number;
	nextPageCursor?: string | null;
	results?: ReaderDocument[];
};

export type ListQuery = {
	/** Fetch exactly these documents, by id. One id per request. */
	id?: string;
	/** ISO 8601; only documents updated after this instant are returned. */
	updatedAfter?: string;
	/**
	 * Ready-to-read location: new, later, shortlist, archive or feed. Reader
	 * accepts one value, not a list.
	 */
	location?: string;
	/** article, email, rss, highlight, note, pdf, epub, tweet or video. */
	category?: string;
	/** Up to five tag names; an empty string matches untagged documents. */
	tag?: string[];
	withHtmlContent?: boolean;
	withRawSourceUrl?: boolean;
	limit?: number;
};

/**
 * Reader paginates by cursor and gives no total page count. A walk that keeps
 * returning cursors is a bug on one side of the wire, not a large library, so
 * pagination stops well before it could run for the whole poll budget.
 */
export const MAX_LIST_PAGES = 1000;

/** What a paginated walk did, so the caller can tell "done" from "cut short". */
export type ListWalk = {
	/** Pages read so far, resumed walks included. */
	pages: number;
	/** True only when the API said there is no next page. */
	completed: boolean;
	/** Why the walk stopped; `incomplete` until it ends. */
	reason: 'done' | 'page_limit' | 'loop' | 'incomplete';
	/** Cursor the next walk should start from when this one was cut short. */
	resumeCursor: string | null;
};

/**
 * Starts a walk, optionally continuing the one a previous poll left unfinished.
 *
 * The walk is passed in and mutated in place because an async generator cannot
 * return a value to a `for await` consumer; without it the caller would advance
 * its watermark after a truncated pass and lose everything past the cut.
 */
export function newWalk(resumeCursor: string | null = null): ListWalk {
	return { pages: 0, completed: false, reason: 'incomplete', resumeCursor };
}

/**
 * Serialises calls to the list endpoint. Reader's limit is per token and per
 * minute, so requests are spaced out rather than fired concurrently.
 */
export type RateLimiter = {
	minGapMs: number;
	nextAllowedAt: number;
};

export function createRateLimiter(
	minGapMs: number = DEFAULT_MIN_GAP_MS,
): RateLimiter {
	return { minGapMs, nextAllowedAt: 0 };
}

export function requireToken(value: unknown): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(
			"Readwise Reader connector config field 'token' (Access Token) " +
				`is required. Create one at ${ACCESS_TOKEN_URL}.`,
		);
	}
	return value.trim();
}

/**
 * Streams every page matching `query`, following `nextPageCursor`.
 *
 * Pages are yielded as they arrive so the caller can commit progress per page
 * instead of buffering the whole library in memory. `walk` records how the walk
 * ended: a caller that hits `MAX_LIST_PAGES` must not advance its watermark,
 * because the pages it did not see are still out there.
 */
export async function* listPages(
	token: string,
	query: ListQuery,
	signal: AbortSignal,
	limiter: RateLimiter = createRateLimiter(0),
	walk: ListWalk = newWalk(),
): AsyncGenerator<ListPage, void, unknown> {
	const visited = new Set<string>();
	let pageCursor: string | null = walk.resumeCursor;

	for (;;) {
		const params = listParams(query);
		if (pageCursor != null) {
			params.set('pageCursor', pageCursor);
		}

		const page = await requestJson<ListPage>(
			`${API_BASE}/list/?${params.toString()}`,
			token,
			signal,
			limiter,
		);
		walk.pages += 1;
		if (walk.pages % 25 === 0) {
			// Gety kills a poll after ten idle minutes. A long library walk makes
			// no other output, so a quiet progress line keeps the host from
			// treating a healthy enumeration as hung and starting it over.
			console.info(`readwise_reader: listed ${walk.pages} page(s) so far`);
		}
		yield page;

		const next = page.nextPageCursor;
		if (typeof next !== 'string' || next === '') {
			walk.completed = true;
			walk.reason = 'done';
			walk.resumeCursor = null;
			return;
		}
		if (visited.has(next)) {
			// A cursor cycle would resume into the same loop, so this walk is
			// reported as finished-with-error rather than resumable.
			console.warn(
				`readwise_reader: Reader repeated page cursor "${next}"; ` +
					'stopping pagination to avoid an infinite loop',
			);
			walk.reason = 'loop';
			walk.resumeCursor = null;
			return;
		}
		visited.add(next);

		if (walk.pages >= MAX_LIST_PAGES) {
			// Keep the cursor the walk stopped at: the next poll continues here
			// instead of re-reading the same thousand pages forever. The caller
			// reports the truncation, so this does not warn twice.
			walk.reason = 'page_limit';
			walk.resumeCursor = next;
			return;
		}
		pageCursor = next;
	}
}

/**
 * Fetches one document by id.
 *
 * Used by the one-shot re-index field: a document already in the index will not
 * be re-written by a delta pass, because Gety skips a document whose
 * `doc_updated_at` has not moved. Reading it by id and letting it be upserted
 * again is the only way to refresh it without rebuilding the whole library.
 */
export async function fetchDocument(
	token: string,
	id: string,
	signal: AbortSignal,
	limiter: RateLimiter = createRateLimiter(0),
	options: { withHtmlContent?: boolean } = {},
): Promise<ReaderDocument | null> {
	const params = listParams({
		id,
		limit: 1,
		withHtmlContent: options.withHtmlContent,
	});
	const page = await requestJson<ListPage>(
		`${API_BASE}/list/?${params.toString()}`,
		token,
		signal,
		limiter,
	);
	return page.results?.[0] ?? null;
}

/** Builds the query string shared by the list and single-document requests. */
function listParams(query: ListQuery): URLSearchParams {
	const params = new URLSearchParams();
	if (query.id != null && query.id !== '') {
		params.set('id', query.id);
	}
	if (query.updatedAfter != null && query.updatedAfter !== '') {
		params.set('updatedAfter', query.updatedAfter);
	}
	if (query.location != null && query.location !== '') {
		params.set('location', query.location);
	}
	if (query.category != null && query.category !== '') {
		params.set('category', query.category);
	}
	for (const tag of query.tag ?? []) {
		params.append('tag', tag);
	}
	if (query.withHtmlContent === true) {
		params.set('withHtmlContent', 'true');
	}
	if (query.withRawSourceUrl === true) {
		params.set('withRawSourceUrl', 'true');
	}
	params.set('limit', String(query.limit ?? DEFAULT_LIMIT));
	return params;
}

async function requestJson<T>(
	url: string,
	token: string,
	signal: AbortSignal,
	limiter: RateLimiter,
	label = '/list/',
): Promise<T> {
	const response = await request(
		url,
		{
			method: 'GET',
			headers: {
				Authorization: `Token ${token}`,
				Accept: 'application/json',
			},
		},
		signal,
		limiter,
	);

	if (!response.ok) {
		throw await describeError(label, response);
	}

	try {
		return await response.json() as T;
	} catch (error) {
		throw new Error(
			`Readwise ${label} returned a body that is not JSON: ${messageOf(error)}`,
			{ cause: error },
		);
	}
}

/**
 * The device has no network at all, as opposed to a request that failed.
 *
 * A laptop that closed its lid or walked out of Wi-Fi range still has a running
 * connector: retrying five times turns a five-second nap into a red error in the
 * log, and Gety records a failed sync for something that will fix itself the
 * moment the network is back. The poll is skipped instead.
 */
export class OfflineError extends Error {
	constructor(cause?: unknown) {
		super(
			'Readwise is unreachable: no network connection',
			{ cause },
		);
		this.name = 'OfflineError';
	}
}

/** Error codes `fetch` raises when the machine itself is offline. */
const OFFLINE_CODES = new Set([
	'ENOTFOUND',
	'EAI_AGAIN',
	'ENETUNREACH',
	'EHOSTUNREACH',
	'ENETDOWN',
	'ECONNREFUSED',
]);

/**
 * Deno's `fetch` has no `.code`/`.cause` on connection failures: the reason is
 * only spelled out in the `TypeError` message. Mid-stream resets (`unexpected
 * eof`, TLS handshake EOF) are deliberately not matched: those are worth a
 * retry, unlike a machine that has no route to the network at all.
 */
const OFFLINE_MESSAGE = new RegExp(
	'(?:dns error|failed to lookup address|network is unreachable|' +
		'no route to host|host is unreachable|connection refused)',
	'i',
);

/** Whether an error means "the network is down" rather than "the server failed". */
export function isOfflineError(error: unknown): boolean {
	if (error instanceof OfflineError) {
		return true;
	}
	if (error == null || typeof error !== 'object') {
		return false;
	}
	const record = error as {
		name?: unknown;
		code?: unknown;
		message?: unknown;
		cause?: unknown;
	};
	if (record.name === 'OfflineError') {
		return true;
	}
	if (typeof record.code === 'string' && OFFLINE_CODES.has(record.code)) {
		return true;
	}
	if (
		(error instanceof TypeError || record.name === 'TypeError') &&
		typeof record.message === 'string' && OFFLINE_MESSAGE.test(record.message)
	) {
		return true;
	}
	if (record.cause != null && isOfflineError(record.cause)) {
		return true;
	}
	return false;
}

/**
 * Retries rate limits, server errors, and dropped connections.
 *
 * Network failures (proxy resets, TLS `unexpected-eof`, DNS hiccups) throw out
 * of `fetch` instead of returning a status, so they must be caught here too or
 * a single dropped socket aborts an entire poll.
 */
async function request(
	url: string,
	init: RequestInit,
	signal: AbortSignal,
	limiter: RateLimiter,
	timeoutMs: number = API_TIMEOUT_MS,
	maxAttempts: number = MAX_ATTEMPTS,
): Promise<Response> {
	for (let attempt = 1;; attempt += 1) {
		await throttle(limiter, signal);

		let response: Response;
		try {
			response = await fetch(url, {
				...init,
				signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
			});
		} catch (error) {
			if (signal.aborted) {
				throw error;
			}
			if (isOfflineError(error)) {
				throw new OfflineError(error);
			}
			if (attempt >= maxAttempts) {
				throw new Error(
					`Readwise request failed after ${attempt} attempts: ${
						messageOf(error)
					}`,
					{ cause: error },
				);
			}
			console.warn(
				`readwise_reader: attempt ${attempt} failed (${
					messageOf(error)
				}); retrying`,
			);
			await sleep(backoffMs(attempt), signal);
			continue;
		}

		if (response.status !== 429 && response.status < 500) {
			return response;
		}
		if (attempt >= maxAttempts) {
			return response;
		}

		await response.body?.cancel().catch(() => {});
		await sleep(retryDelayMs(response, attempt), signal);
	}
}

async function throttle(
	limiter: RateLimiter,
	signal: AbortSignal,
): Promise<void> {
	const wait = limiter.nextAllowedAt - Date.now();
	if (wait > 0) {
		await sleep(wait, signal);
	}
	limiter.nextAllowedAt = Date.now() + limiter.minGapMs;
}

/** The longest a retry waits, so a huge `Retry-After` cannot stall a poll. */
const MAX_RETRY_DELAY_MS = 60_000;

function backoffMs(attempt: number): number {
	return Math.min(500 * 2 ** attempt, 8000);
}

/**
 * How long to wait before retrying a 429 or a 5xx.
 *
 * `Retry-After` is either delay-seconds or an HTTP-date (RFC 9110 §10.2.3).
 * Reading it with `Number()` alone turns a date into `NaN` and falls back to a
 * one-second backoff, which burns all five attempts inside the cool-down window
 * the server asked for. Both shapes are therefore understood here.
 */
export function retryDelayMs(
	response: Response,
	attempt: number,
	now = Date.now(),
): number {
	const raw = response.headers.get('retry-after')?.trim();
	if (raw != null && raw !== '') {
		const seconds = Number(raw);
		if (Number.isFinite(seconds) && seconds > 0) {
			return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
		}
		const at = Date.parse(raw);
		if (Number.isFinite(at)) {
			const wait = at - now;
			if (wait > 0) {
				return Math.min(wait, MAX_RETRY_DELAY_MS);
			}
		}
	}
	return backoffMs(attempt);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error('Readwise request aborted.'));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error('Readwise request aborted.'));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal.addEventListener('abort', onAbort, { once: true });
	});
}

function messageOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}

async function describeError(
	route: string,
	response: Response,
): Promise<Error> {
	const text = await response.text().catch(() => '');
	const detail = extractDetail(text);
	const message = `Readwise ${route} failed with HTTP ${response.status}${
		detail === '' ? '' : `: ${detail}`
	}`;

	if (response.status === 401 || response.status === 403) {
		return new Error(
			`${message}\n` +
				'Readwise rejected the token. Copy a fresh value from ' +
				`${ACCESS_TOKEN_URL} into the connector's 'token' (Access Token) ` +
				'field. ' +
				'Reader tokens are long-lived, but they are invalidated when the ' +
				'account password or Readwise session changes.',
		);
	}

	if (response.status === 429) {
		return new Error(
			`${message}\n` +
				'Readwise rate-limits the Reader API to 20 requests per minute per ' +
				'token. The connector already throttles and retries, so seeing this ' +
				'usually means another client is using the same token or the sync ' +
				'frequency is too high.',
		);
	}

	return new Error(message);
}

/** Readwise returns `{ "detail": "..." }` for API errors. */
function extractDetail(text: string): string {
	const trimmed = text.trim();
	if (trimmed === '') {
		return '';
	}
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed != null && typeof parsed === 'object') {
			const record = parsed as Record<string, unknown>;
			for (const key of ['detail', 'message', 'error']) {
				const value = record[key];
				if (typeof value === 'string' && value.trim() !== '') {
					return value.trim().slice(0, 300);
				}
			}
		}
	} catch {
		// Not JSON: fall through to the raw body.
	}
	return trimmed.slice(0, 300);
}

/** One highlight as the classic API returns it. */
export type V2Highlight = {
	id?: number;
	text?: string | null;
	note?: string | null;
	book_id?: number | null;
	location?: number | null;
	location_type?: string | null;
	highlighted_at?: string | null;
	url?: string | null;
	color?: string | null;
	tags?: { name?: string | null }[] | null;
	is_favorite?: boolean;
	is_discard?: boolean;
	updated?: string | null;
};

/** The book, article, or podcast a v2 highlight belongs to. */
export type V2Book = {
	id?: number;
	title?: string | null;
	author?: string | null;
	category?: string | null;
	source?: string | null;
	num_highlights?: number | null;
};

type V2Page<T> = {
	count?: number;
	next?: string | null;
	results?: T[] | null;
};

/** A complete or partial v2 pull. */
export type V2Pull<T> = {
	items: T[];
	/** False when pagination was cut short, so deletions must be withheld. */
	complete: boolean;
};

/**
 * Reads every highlight in the account, following the `next` link the classic
 * API returns as an absolute URL.
 */
export function listV2Highlights(
	token: string,
	signal: AbortSignal,
	limiter: RateLimiter = createRateLimiter(0),
): Promise<V2Pull<V2Highlight>> {
	return collectV2<V2Highlight>(
		`${V2_BASE}/highlights/?page_size=1000`,
		token,
		signal,
		limiter,
	);
}

/** Reads the book table, keyed by id, so a highlight can name its source. */
export async function listV2Books(
	token: string,
	signal: AbortSignal,
	limiter: RateLimiter = createRateLimiter(0),
): Promise<Map<number, V2Book>> {
	const pull = await collectV2<V2Book>(
		`${V2_BASE}/books/?page_size=1000`,
		token,
		signal,
		limiter,
	);
	const books = new Map<number, V2Book>();
	for (const book of pull.items) {
		if (typeof book.id === 'number') {
			books.set(book.id, book);
		}
	}
	return books;
}

async function collectV2<T>(
	first: string,
	token: string,
	signal: AbortSignal,
	limiter: RateLimiter,
): Promise<V2Pull<T>> {
	const items: T[] = [];
	let url: string | null = first;
	let pages = 0;
	while (url != null) {
		const page: V2Page<T> = await requestJson<V2Page<T>>(
			url,
			token,
			signal,
			limiter,
			'/api/v2/',
		);
		pages += 1;
		if (pages % 25 === 0) {
			console.info(`readwise_reader: read ${pages} page(s) from ${first}`);
		}
		items.push(...(page.results ?? []));
		const next: string | null | undefined = page.next;
		url = typeof next === 'string' && next !== '' ? next : null;
		if (url != null && pages >= MAX_V2_PAGES) {
			console.warn(
				`readwise_reader: stopped reading ${first} after ${pages} page(s); ` +
					'the rest is left for the next poll',
			);
			return { items, complete: false };
		}
	}
	return { items, complete: true };
}
