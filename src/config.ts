/**
 * The connector's configuration, read once per poll.
 *
 * Every field is coerced here instead of at the point of use: Gety hands the
 * connector whatever the settings UI stored, and `--set` on the command line can
 * arrive as a string even for a checkbox. Normalising once keeps the poll loop
 * free of `=== true` checks and makes the defaults a single, testable place.
 */

import {
	type BuildOptions,
	DEFAULT_MAX_CONTENT_KB,
	MAX_CONTENT_KB,
	MAX_DOC_BYTES,
	MIN_CONTENT_KB,
	type ScopeFilter,
	ULID_SOURCE,
} from './docs.ts';
import type { ManifestConfig } from './gen/manifest.d.ts';
import { requireToken } from './readwise.ts';

/**
 * How many polls to wait between deletion reconciliations by default.
 *
 * The connector polls every 5 minutes, so 288 is about once a day: often enough
 * that a deletion shows up the same day, rarely enough that the full id
 * enumeration (one request per 100 documents) stays invisible.
 */
export const DEFAULT_RECONCILE_POLLS = 288;

/**
 * Reader document ids are ULIDs: 26 characters of Crockford base32 (no I, L, O
 * or U).
 *
 * The extractor is deliberately anchored: it only matches a 26-character run
 * that stands on its own, so a longer token is not sliced into a document id by
 * accident. Text around it is allowed, because pasting a Reader URL
 * (`https://read.readwise.io/read/<id>`) is what people actually copy.
 */
const ULID_EXTRACTOR = new RegExp(
	`(?<![0-9A-Za-z])${ULID_SOURCE}(?![0-9A-Za-z])`,
	'gi',
);

/**
 * The escape hatch for the reconcile drift guard: the user has seen the
 * "skipping deletions" warning, knows the library really did shrink, and wants
 * the deletes applied on the next poll without waiting for the confirmation
 * checks to add up.
 */
const FORCE_RECONCILE = /\breconcile[\s_-]*force\b/i;

export type ReindexTarget = {
	/** Exactly what the user typed, stored so one request only runs once. */
	raw: string;
	/** `all` drops the whole index and rebuilds it; otherwise ids are re-read. */
	all: boolean;
	/** Specific documents to re-read, used when `all` is false. */
	ids: string[];
	/** Bypass the deletion drift guard for the reconcile on this poll. */
	force: boolean;
};

export type Options = {
	token: string;
	includeHighlights: boolean;
	includeFeed: boolean;
	fetchFullContent: boolean;
	reconcileDeletes: boolean;
	reconcileIntervalPolls: number;
	/** A one-shot request to re-index documents, consumed by the next poll. */
	reindex: ReindexTarget | null;
	/** Whether the classic API's book highlights are part of the index. */
	includeV2Books: boolean;
	/** Cap on the text of one document, in bytes. */
	maxContentBytes: number;
};

export function readOptions(config: ManifestConfig): Options {
	const raw = (config ?? {}) as unknown as Record<string, unknown>;
	return {
		token: requireToken(raw.token),
		includeHighlights: flag(raw.include_highlights, true),
		includeFeed: flag(raw.include_feed, false),
		fetchFullContent: flag(raw.fetch_full_content, true),
		reconcileDeletes: flag(raw.reconcile_deletes, true),
		reconcileIntervalPolls: positiveInteger(
			raw.reconcile_interval_polls,
			DEFAULT_RECONCILE_POLLS,
		),
		reindex: parseReindex(raw.reindex),
		includeV2Books: flag(raw.include_v2_book_highlights, false),
		maxContentBytes: contentBytes(raw.max_content_kb),
	};
}

/**
 * Turns the `max_content_kb` setting into bytes.
 *
 * The cap exists because a fixed-window embedding pipeline only ever reads the
 * head of a document, so the tail of a 2 MB PDF costs storage and indexing time
 * without improving recall. It is clamped rather than rejected: a typo should
 * not make the connector refuse to start, and values past Gety's hard limit
 * would fail the write anyway.
 */
export function contentBytes(
	value: unknown,
	fallbackKb = DEFAULT_MAX_CONTENT_KB,
): number {
	const kb = typeof value === 'number'
		? value
		: typeof value === 'string' && value.trim() !== ''
		? Number(value)
		: NaN;
	if (!Number.isFinite(kb) || kb <= 0) {
		return Math.min(MAX_DOC_BYTES, fallbackKb * 1024);
	}
	const clamped = Math.min(Math.max(kb, MIN_CONTENT_KB), MAX_CONTENT_KB);
	return Math.round(clamped) * 1024;
}

/**
 * Parses the one-shot re-index field.
 *
 * Accepts `all` (or `*`) to rebuild everything, `reconcile-force` to apply a
 * withheld deletion check, or any text containing document ids to re-read those
 * documents individually. Ids are extracted from URLs too, so pasting a Reader
 * link works. A value with no id and no keyword is treated as a request that
 * matches nothing, so a typo cannot silently trigger a full rebuild — the value
 * is still recorded as consumed, so it will not repeat.
 */
export function parseReindex(value: unknown): ReindexTarget | null {
	if (typeof value !== 'string') {
		return null;
	}
	const raw = value.trim();
	if (raw === '') {
		return null;
	}
	const force = FORCE_RECONCILE.test(raw);
	if (/^(all|\*)$/i.test(raw)) {
		return { raw, all: true, ids: [], force: true };
	}
	const ids = [
		...new Set((raw.match(ULID_EXTRACTOR) ?? []).map((id) => id.toLowerCase())),
	];
	return { raw, all: false, ids, force };
}

/**
 * What a document belongs to, as far as Gety is concerned. Changing any of these
 * changes which documents exist, so the stored index has to be rebuilt.
 */
export function scopeSignature(
	options: ScopeFilter & { includeV2Books?: boolean },
): string {
	return `highlights=${options.includeHighlights};feed=${options.includeFeed}` +
		`;books=${options.includeV2Books === true}`;
}

/**
 * What a document contains. Changing this cannot be fixed by re-reading
 * timestamps — Gety only re-writes a document whose `doc_updated_at` moved — so
 * a change here also rebuilds the index.
 */
export function contentSignature(options: BuildOptions): string {
	return `full=${options.fetchFullContent}`;
}

function flag(value: unknown, fallback: boolean): boolean {
	if (typeof value === 'boolean') {
		return value;
	}
	if (typeof value === 'string') {
		const text = value.trim().toLowerCase();
		if (text === 'true' || text === '1' || text === 'yes') {
			return true;
		}
		if (text === 'false' || text === '0' || text === 'no') {
			return false;
		}
	}
	return fallback;
}

function positiveInteger(value: unknown, fallback: number): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 1) {
		return fallback;
	}
	return Math.floor(parsed);
}
