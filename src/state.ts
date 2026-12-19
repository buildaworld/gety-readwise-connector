/**
 * What the connector remembers between polls.
 *
 * Gety stores the object returned as `state` and hands it back as `lastState` on
 * the next poll; it is opaque to Gety and may come back undefined, partial, or
 * from an older build of this connector. Everything read out of it therefore
 * goes through `normalizeState`, which never trusts a field it did not write
 * itself.
 */

/** Bumped when the stored shape changes in a way old states cannot satisfy. */
export const STATE_VERSION = 2;

/**
 * `updatedAfter` is both inclusive and applied to a timestamp Reader reports at
 * microsecond precision, which `Date.parse` truncates to milliseconds. Starting
 * a delta pass a few minutes before the watermark costs one page and removes the
 * risk of skipping a document updated in the same instant as the previous pass.
 */
export const CURSOR_OVERLAP_MS = 5 * 60 * 1000;

export type ReaderState = {
	version?: number;
	/** Which documents the index is meant to hold; a change forces a rebuild. */
	scope?: string | null;
	/** How their content was extracted; a change forces a rebuild. */
	content?: string | null;
	/** Version of the document builder; a change forces a rebuild. */
	extract?: string | null;
	/** ISO timestamp: everything at or after this is re-read next poll. */
	cursor?: string | null;
	/** Ids believed to be in the index, so a rebuild can delete them first. */
	ids?: string[] | null;
	/**
	 * Page cursor of a walk that hit the pagination limit. While this is set the
	 * watermark is not advancing, and the next poll continues the same walk
	 * instead of starting over.
	 */
	resumeCursor?: string | null;
	/** Polls since the last full deletion check. */
	pollsSinceReconcile?: number | null;
	/** Back-to-back truncated enumerations, see `planReconcile`. */
	collapses?: number | null;
	/** The same counter for the classic-API book highlights, tracked separately. */
	v2Collapses?: number | null;
	/** Last `reindex` request acted on, so one request only runs once. */
	lastReindex?: string | null;
	/**
	 * Titles of the documents in the index, keyed by id.
	 *
	 * A highlight's own title is its excerpt, so the book or article it came
	 * from is only findable through this copy: a delta pass that returns just the
	 * highlight cannot read the parent's title from Reader without a second
	 * request per highlight.
	 */
	titles?: Record<string, string> | null;
	/** Authors of those documents, so a highlight can be attributed. */
	authors?: Record<string, string> | null;
	/**
	 * Ids of the classic-API book highlights in the index. Reader never lists
	 * them, so their deletions are checked against the classic API's own pull.
	 */
	v2ids?: string[] | null;
};

export function emptyState(): ReaderState {
	return {
		version: STATE_VERSION,
		scope: null,
		content: null,
		extract: null,
		cursor: null,
		ids: [],
		resumeCursor: null,
		pollsSinceReconcile: 0,
		collapses: 0,
		v2Collapses: 0,
		lastReindex: null,
		titles: {},
		authors: {},
		v2ids: [],
	};
}

/**
 * Coerces whatever Gety persisted into a usable state.
 *
 * A state it cannot make sense of is treated as "nothing indexed yet": the poll
 * then does a full pass, which is slow but always correct, rather than trusting
 * an unknown cursor and silently indexing nothing.
 */
export function normalizeState(raw: unknown): ReaderState {
	if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
		return emptyState();
	}
	const record = raw as Record<string, unknown>;
	const polls = Number(record.pollsSinceReconcile);
	const collapses = Number(record.collapses);
	const v2Collapses = Number(record.v2Collapses);
	return {
		version: finiteInteger(record.version) ?? STATE_VERSION,
		scope: typeof record.scope === 'string' ? record.scope : null,
		content: typeof record.content === 'string' ? record.content : null,
		extract: typeof record.extract === 'string' ? record.extract : null,
		cursor: typeof record.cursor === 'string' && record.cursor !== ''
			? record.cursor
			: null,
		ids: stringList(record.ids),
		resumeCursor: typeof record.resumeCursor === 'string' &&
				record.resumeCursor !== ''
			? record.resumeCursor
			: null,
		pollsSinceReconcile: Number.isFinite(polls) && polls >= 0
			? Math.floor(polls)
			: 0,
		collapses: Number.isFinite(collapses) && collapses >= 0
			? Math.floor(collapses)
			: 0,
		v2Collapses: Number.isFinite(v2Collapses) && v2Collapses >= 0
			? Math.floor(v2Collapses)
			: 0,
		lastReindex: typeof record.lastReindex === 'string' && record.lastReindex
			? record.lastReindex
			: null,
		titles: titleMap(record.titles),
		authors: titleMap(record.authors),
		v2ids: stringList(record.v2ids),
	};
}

/** Keeps only the id → title pairs that are short, non-empty strings. */
function titleMap(value: unknown): Record<string, string> {
	const result: Record<string, string> = {};
	if (value == null || typeof value !== 'object' || Array.isArray(value)) {
		return result;
	}
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === 'string' && entry !== '' && key !== '') {
			result[key] = entry.length > 200 ? entry.slice(0, 200) : entry;
		}
	}
	return result;
}

/**
 * Moves an ISO timestamp back by `overlapMs`, so an inclusive `updatedAfter`
 * re-reads the boundary. An unparseable cursor is returned untouched: the API
 * will then reject it and the poll restarts from a full pass, which is better
 * than guessing a timestamp.
 */
export function overlapCursor(
	cursor: string,
	overlapMs = CURSOR_OVERLAP_MS,
): string {
	const parsed = Date.parse(cursor);
	if (!Number.isFinite(parsed)) {
		return cursor;
	}
	return new Date(parsed - overlapMs).toISOString();
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const seen = new Set<string>();
	for (const entry of value) {
		if (typeof entry === 'string' && entry !== '') {
			seen.add(entry);
		}
	}
	return [...seen];
}

function finiteInteger(value: unknown): number | undefined {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? Math.floor(parsed) : undefined;
}
