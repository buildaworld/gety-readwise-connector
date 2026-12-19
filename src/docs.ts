/**
 * Turning a Reader document into a Gety document.
 *
 * This is the only place that decides what a document says, so the rest of the
 * connector never has to reason about Reader's field quirks (`tags` as an
 * object, highlights without a title, `content` present only sometimes).
 */

import type { JsonValue, WireDoc } from '@gety-ai/connector-sdk';
import { htmlToMarkdown } from './html.ts';
import { READER_READ_URL, type ReaderDocument } from './readwise.ts';

export const DOC_TYPES = {
	document: 'readwise_reader:document',
	highlight: 'readwise_reader:highlight',
	note: 'readwise_reader:note',
} as const;

export type DocumentKind = keyof typeof DOC_TYPES;

/** Reader's RSS inbox. Excluded from the index unless the user opts in. */
export const FEED_LOCATION = 'feed';

/**
 * Gety stores documents in a content-addressed blob store; a runaway
 * `html_content` (some PDFs) must not be able to push a multi-megabyte string
 * through it. This keeps one oversized document from bloating the index.
 */
export const MAX_DOC_BYTES = 8 * 1024 * 1024;

/** Default cap on a single document's text, in KiB. */
export const DEFAULT_MAX_CONTENT_KB = 512;

/** Smallest cap the setting accepts: below this a long article loses its point. */
export const MIN_CONTENT_KB = 32;

/** Largest cap the setting accepts: Gety rejects anything past 8 MB. */
export const MAX_CONTENT_KB = 8 * 1024;

/**
 * The body of a Reader id: 26 characters of Crockford base32 (no I, L, O, U).
 * Kept here so the config parser and the de-duplication check cannot drift.
 */
export const ULID_SOURCE = '[0-9A-HJKMNP-TV-Z]{26}';

const TITLE_LIMIT = 80;
const LOOKS_LIKE_HTML = /<\/?[a-zA-Z][^>]*>/;
const encoder = new TextEncoder();

/** The flags that decide which documents exist at all. */
export type ScopeFilter = {
	includeHighlights: boolean;
	includeFeed: boolean;
};

/** The flags that decide what a document contains. */
export type BuildOptions = {
	fetchFullContent: boolean;
	/** Cap on the text of one document, in bytes. */
	maxContentBytes?: number;
};

/** What the builder knows about the document a highlight came from. */
export type ParentInfo = {
	title?: string | null;
	author?: string | null;
};

/** Derived reading state, so Gety can filter on it. */
export type ReadStatus = 'unread' | 'reading' | 'read';

export type DocContent = {
	text: string;
	format: 'markdown' | 'plaintext';
};

export function idOf(doc: ReaderDocument): string | null {
	if (typeof doc.id !== 'string') {
		return null;
	}
	const id = doc.id.trim();
	return id === '' ? null : id;
}

export function documentKind(doc: ReaderDocument): DocumentKind {
	const category = typeof doc.category === 'string'
		? doc.category.trim().toLowerCase()
		: '';
	if (category === 'note') {
		return 'note';
	}
	if (category === 'highlight') {
		return 'highlight';
	}
	// A highlight always carries a parent, so a missing category is still a child.
	if (typeof doc.parent_id === 'string' && doc.parent_id.trim() !== '') {
		return 'highlight';
	}
	return 'document';
}

export function isInScope(doc: ReaderDocument, filter: ScopeFilter): boolean {
	if (!filter.includeFeed && doc.location === FEED_LOCATION) {
		return false;
	}
	if (!filter.includeHighlights && documentKind(doc) !== 'document') {
		return false;
	}
	return true;
}

export function docTypeFor(kind: DocumentKind): string {
	return DOC_TYPES[kind];
}

/**
 * The canonical Reader URL for a document.
 *
 * Reader's own `url` field embeds the document's current location
 * (`read.readwise.io/feed/read/<id>`), so it breaks as soon as the reader moves
 * the document out of the feed. The id is stable; this form is not.
 */
export function readerUrl(id: string): string {
	return `${READER_READ_URL}/${encodeURIComponent(id)}`;
}

/** Reader returns `tags` as an object keyed by tag name, and sometimes a list. */
export function tagList(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value
			.filter((item): item is string => typeof item === 'string')
			.map((item) => item.trim())
			.filter((item) => item !== '');
	}
	if (value != null && typeof value === 'object') {
		return Object.keys(value as Record<string, unknown>)
			.map((key) => key.trim())
			.filter((key) => key !== '');
	}
	return [];
}

/** Returns the value only when Gety will accept it as an RFC 3339 timestamp. */
export function rfc3339(value: unknown): string | null {
	if (typeof value !== 'string') {
		return null;
	}
	const trimmed = value.trim();
	if (trimmed === '' || Number.isNaN(Date.parse(trimmed))) {
		return null;
	}
	return trimmed;
}

export function buildDoc(
	doc: ReaderDocument,
	options: BuildOptions,
	parent?: ParentInfo | null,
): WireDoc | null {
	const id = idOf(doc);
	if (id == null) {
		return null;
	}

	const kind = documentKind(doc);
	const metadata: Record<string, JsonValue> = {
		url: readerUrl(id),
		kind,
	};

	// Every metadata key is optional: Reader omits fields it has no value for,
	// and Gety rejects explicit nulls inside metadata.
	const strings: [string, unknown][] = [
		['created_at', rfc3339(doc.created_at)],
		['author', doc.author],
		['site_name', doc.site_name],
		['category', doc.category],
		['location', doc.location],
		['source', doc.source],
		['source_url', doc.source_url],
		['published_date', doc.published_date],
		['reading_time', doc.reading_time],
		// Indexed through `schema.extra_gety_indexed_fields` so a personal note
		// stays searchable even when the document's own text overshadows it.
		['note', doc.notes],
	];
	for (const [key, value] of strings) {
		const text = nonEmptyString(value);
		if (text != null) {
			metadata[key] = text;
		}
	}

	const status = deriveReadStatus(doc);
	if (status != null) {
		metadata.read_status = status;
	}

	const tags = tagList(doc.tags);
	if (tags.length > 0) {
		metadata.tags = tags.join(', ');
	}
	if (typeof doc.word_count === 'number' && Number.isFinite(doc.word_count)) {
		metadata.word_count = doc.word_count;
	}
	if (
		typeof doc.reading_progress === 'number' &&
		Number.isFinite(doc.reading_progress)
	) {
		metadata.reading_progress = doc.reading_progress;
	}
	// A highlight's own title is the excerpt, so searching for the book it came
	// from would only ever find the parent document. The parent's title is
	// copied in and declared as a fast-text field for that reason.
	const parentName = nonEmptyString(parent?.title);
	if (parentName != null && kind !== 'document') {
		metadata.parent_title = parentName;
	}
	const parentAuthor = nonEmptyString(parent?.author);
	if (parentAuthor != null && kind !== 'document') {
		metadata.parent_author = parentAuthor;
	}

	const highlightLocation = formatHighlightLocation(doc.highlight_location);
	if (highlightLocation != null) {
		metadata.highlight_location = highlightLocation;
	}
	if (
		typeof doc.highlight_offset === 'number' &&
		Number.isFinite(doc.highlight_offset)
	) {
		metadata.highlight_offset = doc.highlight_offset;
	}

	const wire: WireDoc = {
		id,
		title: titleFor(doc, kind),
		doc_type: docTypeFor(kind),
		metadata,
	};

	const parentId = nonEmptyString(doc.parent_id);
	if (parentId != null) {
		wire.parent_id = parentId;
	}

	const updatedAt = rfc3339(doc.updated_at);
	if (updatedAt != null) {
		wire.doc_updated_at = updatedAt;
	}

	const content = buildContent(doc, options, parent);
	if (content != null) {
		wire.content = content.text;
		wire.content_format = content.format;
		wire.original_file_size = encoder.encode(content.text).length;
	}

	return wire;
}

/**
 * Prefers the document's full text, then the document's own passage, then the
 * summary and personal note, which is all Reader stores for documents it could
 * not extract anything from.
 *
 * `html_content` is only populated for documents Reader managed to parse. A
 * saved tweet, a short email, or an import whose readability pass failed comes
 * back with the body in `content` (or the documented `text`) and no HTML at all;
 * without the direct read those documents would index as a bare title.
 */
export function buildContent(
	doc: ReaderDocument,
	options: BuildOptions,
	parent?: ParentInfo | null,
): DocContent | null {
	const limit = options.maxContentBytes ?? MAX_DOC_BYTES;
	// HTML is far bulkier than the Markdown it renders to; trimming it to a
	// generous multiple of the content cap keeps a multi-megabyte EPUB/PDF from
	// being fully tokenised only to be cut back to `limit` afterwards. The 2 MiB
	// floor keeps small caps from clipping ordinary articles.
	const maxHtmlChars = limit < MAX_DOC_BYTES
		? Math.max(limit * 8, 2 * 1024 * 1024)
		: undefined;
	const kind = documentKind(doc);
	let body: DocContent | null = null;

	if (options.fetchFullContent) {
		const html = nonEmptyString(doc.html_content);
		if (html != null) {
			const markdown = htmlToMarkdown(html, maxHtmlChars);
			if (markdown.trim() !== '') {
				body = { text: markdown, format: 'markdown' };
			}
		}
	}

	if (body == null) {
		const raw = nonEmptyString(doc.content) ?? nonEmptyString(doc.text);
		if (raw != null) {
			const looksLikeHtml = LOOKS_LIKE_HTML.test(raw);
			const text = looksLikeHtml ? htmlToMarkdown(raw, maxHtmlChars) : raw;
			if (text.trim() !== '') {
				body = { text, format: looksLikeHtml ? 'markdown' : 'plaintext' };
			}
		}
	}

	if (kind === 'document') {
		return capContent(pinnedDocument(doc, body), limit);
	}

	// A highlight is nothing without its passage, but it is much less useful
	// without the book or article it came from: a chunk that says only
	// "基站支持的功能有…" retrieves no context. The byline carries the parent
	// into the body so a RAG pipeline sees it in the same chunk.
	const byline = childByline(doc, parent);
	const note = nonEmptyString(doc.notes);
	const parts: string[] = [];
	if (body != null) {
		parts.push(body.text);
	}
	if (byline != null) {
		parts.push(byline);
	}
	if (note != null && !(body?.text ?? '').includes(note)) {
		parts.push(note);
	}
	if (parts.length === 0) {
		return null;
	}
	const markdown = body?.format === 'markdown' || byline != null;
	return capContent({
		text: parts.join('\n\n'),
		format: markdown ? 'markdown' : 'plaintext',
	}, limit);
}

/**
 * The document body with Reader's own summary and running note pinned on top.
 *
 * A fixed-window RAG pipeline reads roughly the first chunk of a document, and
 * Reader has already distilled the article into `summary` (Ghostreader) plus
 * whatever the reader wrote in `notes`. Putting them at the head means the most
 * concentrated version of the document is what gets embedded and retrieved;
 * the full text follows so nothing is lost.
 */
function pinnedDocument(
	doc: ReaderDocument,
	body: DocContent | null,
): DocContent | null {
	const blocks: string[] = [];
	const summary = nonEmptyString(doc.summary);
	if (summary != null) {
		blocks.push(`> **AI summary**\n>\n${quote(summary)}`);
	}
	const note = nonEmptyString(doc.notes);
	if (note != null) {
		blocks.push(`> **My note**\n>\n${quote(note)}`);
	}
	if (blocks.length === 0) {
		return body;
	}
	const head = blocks.join('\n\n');
	if (body == null) {
		return { text: head, format: 'markdown' };
	}
	return { text: `${head}\n\n---\n\n${body.text}`, format: 'markdown' };
}

/** Prefixes every line so a multi-paragraph value stays one blockquote. */
function quote(text: string): string {
	return text.split(/\r?\n/).map((line) =>
		line.trim() === '' ? '>' : `> ${line}`
	).join('\n');
}

/** The attribution line a highlight or note gets, if the parent is known. */
function childByline(
	doc: ReaderDocument,
	parent?: ParentInfo | null,
): string | null {
	const title = nonEmptyString(parent?.title);
	const author = nonEmptyString(parent?.author) ??
		nonEmptyString(doc.author);
	if (author != null && title != null) {
		return `— **${author}**, *${title}*`;
	}
	if (title != null) {
		return `— *${title}*`;
	}
	if (author != null) {
		return `— **${author}**`;
	}
	return null;
}

/**
 * Where the reader is in a document, derived from `reading_progress` and
 * `location` because Reader exposes no single status field.
 */
export function deriveReadStatus(doc: ReaderDocument): ReadStatus | null {
	const progress = typeof doc.reading_progress === 'number' &&
			Number.isFinite(doc.reading_progress)
		? doc.reading_progress
		: null;
	if (doc.location === 'archive') {
		return 'read';
	}
	if (progress == null) {
		return null;
	}
	if (progress >= 1) {
		return 'read';
	}
	return progress > 0 ? 'reading' : 'unread';
}

/**
 * The passage a highlight quotes, or the body of a note.
 *
 * Reader returns it in `content` for child documents. `text` is read as well
 * because the API reference documents it, though the live endpoint never sends
 * it; `html_content` is only populated for whole documents.
 */
export function passageText(doc: ReaderDocument): string | null {
	const raw = nonEmptyString(doc.content) ?? nonEmptyString(doc.text);
	if (raw == null) {
		return null;
	}
	const text = LOOKS_LIKE_HTML.test(raw) ? htmlToMarkdown(raw) : raw;
	return text.trim() === '' ? null : text;
}

/**
 * Reader returns highlights and notes with no title of their own. Falling back
 * to the document URL turns every search result into a wall of
 * `read.readwise.io` links, so prefer whatever text the document does carry and
 * only then a readable placeholder.
 */
export function titleFor(doc: ReaderDocument, kind: DocumentKind): string {
	const explicit = nonEmptyString(doc.title);
	if (explicit != null) {
		return explicit;
	}
	if (kind !== 'document') {
		const text = passageText(doc) ?? nonEmptyString(doc.notes) ??
			nonEmptyString(doc.summary);
		if (text != null) {
			return truncateTitle(text);
		}
		return kind === 'note' ? 'Reader note' : 'Reader highlight';
	}
	return firstNonEmpty(doc.source_url, doc.url, 'Untitled');
}

export function truncateTitle(text: string, limit = TITLE_LIMIT): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	if (flat.length <= limit) {
		return flat;
	}
	return `${flat.slice(0, limit - 1).trimEnd()}\u2026`;
}

/**
 * `highlight_location` is `<start>,<end>`: serialized DOM positions inside the
 * parent's HTML. Kept as an opaque string so it still resolves to the same
 * passage after the parent's markup changes.
 */
export function formatHighlightLocation(value: unknown): string | null {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed === '' ? null : trimmed;
	}
	if (Array.isArray(value)) {
		const parts = value.filter((part): part is string =>
			typeof part === 'string' && part.trim() !== ''
		);
		return parts.length === 0 ? null : parts.join(',');
	}
	return null;
}

/**
 * Trims oversized text to the Gety size limit.
 *
 * A UTF-8 character costs at most four bytes, so a string longer than the limit
 * in characters is always over it in bytes. Slicing on that bound first keeps a
 * 50 MB document from being encoded into a 50 MB `Uint8Array` just to measure
 * it; only the slice that might still fit is ever encoded again.
 */
function capContent(
	content: DocContent | null,
	limit: number = MAX_DOC_BYTES,
): DocContent | null {
	if (content == null) {
		return null;
	}
	const label = limit >= 1024 * 1024 && limit % (1024 * 1024) === 0
		? `${limit / (1024 * 1024)} MB`
		: `${Math.round(limit / 1024)} KB`;
	const note = `\n\n[readwise_reader: document truncated at ${label}]`;
	let text = content.text;
	if (text.length > limit) {
		text = text.slice(0, limit);
	} else if (encoder.encode(text).length <= limit) {
		return content;
	}

	// Shrink in whole KiB steps from just under the limit: a handful of
	// iterations at most, and every string encoded here already fits comfortably.
	let cut = text.length;
	while (cut > 0 && encoder.encode(text.slice(0, cut)).length > limit) {
		cut = Math.max(0, cut - 1024);
	}
	if (cut === 0) {
		return content;
	}
	return {
		...content,
		text: `${text.slice(0, cut).trimEnd()}${note}`,
	};
}

function firstNonEmpty(...values: unknown[]): string {
	for (const value of values) {
		const text = nonEmptyString(value);
		if (text != null) {
			return text;
		}
	}
	return 'Untitled';
}

function nonEmptyString(value: unknown): string | null {
	if (typeof value !== 'string') {
		return null;
	}
	const trimmed = value.trim();
	return trimmed === '' ? null : trimmed;
}

/** Doc type for a highlight imported from Kindle, Apple Books, or paper. */
export const BOOK_HIGHLIGHT_TYPE = 'readwise_reader:book_highlight';

/** Returns the Reader document id a URL points at, if it contains one. */
export function ulidIn(value: unknown): string | null {
	if (typeof value !== 'string') {
		return null;
	}
	// Reader ids are lower case, so the match is case-insensitive; the id keeps
	// the case it was written in, which is how the index spells it.
	const match = new RegExp(
		`(?<![0-9A-Za-z])${ULID_SOURCE}(?![0-9A-Za-z])`,
		'i',
	).exec(value);
	return match?.[0] ?? null;
}

/** The subset of a v2 highlight this builder reads. */
type BookHighlightInput = {
	id?: number | null;
	text?: string | null;
	note?: string | null;
	location?: number | null;
	highlighted_at?: string | null;
	url?: string | null;
	updated?: string | null;
	tags?: { name?: string | null }[] | null;
};

/** The subset of a v2 book this builder reads. */
type BookInput = {
	title?: string | null;
	author?: string | null;
	category?: string | null;
	source?: string | null;
};

/**
 * A deterministic Gety id for a classic-API highlight.
 *
 * The classic API identifies highlights by an integer, and Gety ids elsewhere
 * are 26-character ULIDs, so the number is spelled out in hex inside a ULID-
 * shaped string. `RW2` is not a valid ULID timestamp prefix, which keeps these
 * ids from ever colliding with a Reader document id.
 */
export function bookHighlightId(id: number): string {
	const hex = Math.trunc(Math.abs(id)).toString(16).toUpperCase().padStart(
		23,
		'0',
	);
	return `RW2${hex}`;
}

/**
 * Turns a classic-API highlight into a Gety document.
 *
 * These highlights carry no HTML: the passage is plain text, the note is
 * optional, and the title is the opening of the passage, since a highlight has
 * no title of its own.
 */
export function buildBookHighlight(
	highlight: BookHighlightInput,
	book: BookInput | null,
): WireDoc | null {
	const number = typeof highlight.id === 'number' &&
			Number.isFinite(highlight.id)
		? highlight.id
		: null;
	const passage = nonEmptyString(highlight.text);
	if (number == null || passage == null) {
		return null;
	}

	const note = nonEmptyString(highlight.note);
	const bookTitle = nonEmptyString(book?.title);
	const metadata: Record<string, JsonValue> = {
		kind: 'book_highlight',
		readwise_id: String(number),
	};

	const strings: [string, unknown][] = [
		['url', highlight.url],
		['parent_title', bookTitle],
		['author', book?.author],
		['category', book?.category],
		['source', book?.source],
		['created_at', rfc3339(highlight.highlighted_at)],
		['note', note],
	];
	for (const [key, value] of strings) {
		const text = nonEmptyString(value);
		if (text != null) {
			metadata[key] = text;
		}
	}

	const tags = tagList(
		(highlight.tags ?? []).map((tag) => tag?.name ?? '').filter((name) =>
			name !== ''
		),
	);
	if (tags.length > 0) {
		metadata.tags = tags.join(', ');
	}
	if (
		typeof highlight.location === 'number' &&
		Number.isFinite(highlight.location)
	) {
		metadata.highlight_location = highlight.location;
	}

	const parts = [passage];
	if (bookTitle != null || book?.author != null) {
		parts.push(
			childByline({}, {
				title: bookTitle,
				author: book?.author ?? null,
			}) ?? '',
		);
	}
	if (note != null && !passage.includes(note)) {
		parts.push(note);
	}
	const text = parts.filter((part) => part !== '').join('\n\n');

	const wire: WireDoc = {
		id: bookHighlightId(number),
		title: truncateTitle(passage, TITLE_LIMIT) ??
			bookTitle ??
			'Book highlight',
		doc_type: BOOK_HIGHLIGHT_TYPE,
		metadata,
		content: text,
		content_format: 'plaintext',
		original_file_size: encoder.encode(text).length,
	};

	const updatedAt = rfc3339(highlight.updated) ??
		rfc3339(highlight.highlighted_at);
	if (updatedAt != null) {
		wire.doc_updated_at = updatedAt;
	}
	return wire;
}
