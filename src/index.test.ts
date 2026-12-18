import assert from 'node:assert/strict';
import type { JsonValue } from '@gety-ai/connector-sdk';
import { scopeSignature } from './config.ts';
import {
	bookHighlightId,
	buildBookHighlight,
	buildDoc,
	documentKind,
	isInScope,
	readerUrl,
	rfc3339,
	tagList,
} from './docs.ts';
import { overlapCursor } from './state.ts';
import type { ReaderDocument } from './readwise.ts';

function metadataOf(doc: { metadata?: unknown }): Record<string, JsonValue> {
	return (doc.metadata ?? {}) as Record<string, JsonValue>;
}

const FULL: ReaderDocument = {
	id: '01abc',
	title: 'The Story of the DuckTales Theme',
	author: 'Darryn King',
	site_name: 'Vanity Fair',
	category: 'article',
	location: 'new',
	source: 'Reader add from import URL',
	source_url: 'https://example.com/ducktales',
	tags: { 'reading-list': {}, research: {} },
	word_count: 2678,
	reading_time: '11 mins',
	reading_progress: 0.5,
	created_at: '2022-12-08T02:53:29.639650+00:00',
	updated_at: '2022-12-13T20:37:42.544298+00:00',
	published_date: '2017-08-09',
	summary: 'A woo-hoo heard around the world.',
	notes: 'A sample note',
	parent_id: null,
	html_content: '<h1>DuckTales</h1><p>Body <strong>text</strong>.</p>',
};

Deno.test('buildDoc maps a Reader document onto the Gety document contract', () => {
	const doc = buildDoc(FULL, { fetchFullContent: true });
	assert.ok(doc);

	assert.equal(doc.id, '01abc');
	assert.equal(doc.title, 'The Story of the DuckTales Theme');
	assert.equal(doc.doc_type, 'readwise_reader:document');
	assert.equal(doc.content_format, 'markdown');
	// Reader's Ghostreader summary and the reader's own note are pinned above
	// the body, so the head of the document (what a RAG pipeline retrieves) is
	// the distilled version rather than the first paragraph of boilerplate.
	assert.equal(
		doc.content,
		'> **AI summary**\n>\n> A woo-hoo heard around the world.\n\n' +
			'> **My note**\n>\n> A sample note\n\n---\n\n' +
			'# DuckTales\n\nBody **text**.',
	);
	assert.equal(
		doc.doc_updated_at,
		'2022-12-13T20:37:42.544298+00:00',
	);

	const metadata = metadataOf(doc);
	assert.equal(metadata.url, 'https://read.readwise.io/read/01abc');
	assert.equal(metadata.kind, 'document');
	assert.equal(metadata.created_at, '2022-12-08T02:53:29.639650+00:00');
	assert.equal(metadata.author, 'Darryn King');
	assert.equal(metadata.site_name, 'Vanity Fair');
	assert.equal(metadata.category, 'article');
	assert.equal(metadata.location, 'new');
	assert.equal(metadata.source, 'Reader add from import URL');
	assert.equal(metadata.source_url, 'https://example.com/ducktales');
	assert.equal(metadata.published_date, '2017-08-09');
	assert.equal(metadata.reading_time, '11 mins');
	assert.equal(metadata.reading_progress, 0.5);
	assert.equal(metadata.word_count, 2678);
	assert.equal(metadata.tags, 'reading-list, research');
	assert.equal(metadata.note, 'A sample note');
});

Deno.test('buildDoc labels highlights and notes as children of their document', () => {
	const highlight = buildDoc({
		id: 'hl-1',
		title: 'A passage',
		category: 'highlight',
		parent_id: '01abc',
		notes: 'Why this matters',
		updated_at: '2026-02-02T00:00:00+00:00',
	}, { fetchFullContent: true });
	assert.ok(highlight);
	assert.equal(highlight.doc_type, 'readwise_reader:highlight');
	assert.equal(highlight.parent_id, '01abc');
	assert.equal(highlight.content, 'Why this matters');
	assert.equal(highlight.content_format, 'plaintext');

	const note = buildDoc({
		id: 'note-1',
		title: 'A note',
		category: 'note',
		parent_id: 'hl-1',
	}, { fetchFullContent: true });
	assert.ok(note);
	assert.equal(note.doc_type, 'readwise_reader:note');
	assert.equal(note.parent_id, 'hl-1');
	// No body, summary or note text: title-only document, still indexed.
	assert.equal(note.content, undefined);
});

Deno.test('buildDoc titles a highlight from its text instead of its URL', () => {
	// Reader returns no title for highlight documents, so a URL fallback turns
	// every search result into an indistinguishable read.readwise.io link.
	const doc = buildDoc({
		id: 'hl-2',
		url: 'https://read.readwise.io/read/hl-2',
		category: 'highlight',
		parent_id: '01abc',
		notes: 'The line I actually cared about',
	}, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal(doc.title, 'The line I actually cared about');
});

Deno.test('buildDoc never titles a textless highlight with its URL', () => {
	const doc = buildDoc({
		id: 'hl-3',
		url: 'https://read.readwise.io/read/hl-3',
		source_url: 'https://example.com/article',
		category: 'highlight',
		parent_id: '01abc',
	}, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal(doc.title, 'Reader highlight');
	assert.equal(doc.content, undefined);
	// The link is still indexed as metadata, just not as the title.
	const metadata = metadataOf(doc);
	assert.equal(metadata.url, 'https://read.readwise.io/read/hl-3');
});

Deno.test('buildDoc uses a highlight passage when the API returns one', () => {
	const doc = buildDoc({
		id: 'hl-4',
		category: 'highlight',
		parent_id: '01abc',
		content: 'Attention is all you need',
		notes: 'the whole paper in one line',
		highlight_location: '0.1.2.3,0.1.2.9',
		highlight_offset: 42,
	}, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal(doc.title, 'Attention is all you need');
	assert.equal(
		doc.content,
		'Attention is all you need\n\nthe whole paper in one line',
	);
	const metadata = metadataOf(doc);
	assert.equal(metadata.highlight_location, '0.1.2.3,0.1.2.9');
	assert.equal(metadata.highlight_offset, 42);
});

Deno.test('buildDoc keeps the URL fallback for a titleless document', () => {
	const doc = buildDoc({
		id: 'doc-1',
		category: 'article',
		source_url: 'https://example.com/x',
	}, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal(doc.title, 'https://example.com/x');
});

Deno.test('buildDoc treats a parent-less category as a child anyway', () => {
	const doc = buildDoc({
		id: 'orphan',
		title: 'Orphan highlight',
		parent_id: '01abc',
	}, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal(doc.doc_type, 'readwise_reader:highlight');
});

Deno.test('buildDoc falls back to summary and note as plain text', () => {
	const doc = buildDoc(
		{ id: 'x', title: 'T', summary: 'Sum', notes: 'Note' },
		{ fetchFullContent: true },
	);
	assert.ok(doc);
	assert.equal(
		doc.content,
		'> **AI summary**\n>\n> Sum\n\n> **My note**\n>\n> Note',
	);
	assert.equal(doc.content_format, 'markdown');
});

Deno.test('buildDoc drops the body when full text is disabled', () => {
	const doc = buildDoc(FULL, { fetchFullContent: false });
	assert.ok(doc);
	assert.equal(
		doc.content,
		'> **AI summary**\n>\n> A woo-hoo heard around the world.\n\n' +
			'> **My note**\n>\n> A sample note',
	);
	assert.equal(doc.content_format, 'markdown');
});

Deno.test('buildDoc writes content only when there is something to index', () => {
	const doc = buildDoc({ id: 'x', title: 'T' }, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal('content' in doc, false);
	assert.equal('content_format' in doc, false);
	assert.equal('original_file_size' in doc, false);
});

Deno.test('buildDoc reports the byte size of the indexed content', () => {
	const doc = buildDoc({
		id: 'x',
		title: 'T',
		html_content: '<p>caf\u00e9</p>',
	}, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal(doc.content, 'caf\u00e9');
	assert.equal(doc.original_file_size, 5);
});

Deno.test('buildDoc falls back through the available titles', () => {
	const fromUrl = buildDoc(
		{ id: 'x', source_url: 'https://example.com/s' },
		{ fetchFullContent: true },
	);
	assert.equal(fromUrl?.title, 'https://example.com/s');

	const untitled = buildDoc({ id: 'x' }, { fetchFullContent: true });
	assert.equal(untitled?.title, 'Untitled');
});

Deno.test('buildDoc rejects a document without a usable id', () => {
	assert.equal(buildDoc({ title: 'No id' }, { fetchFullContent: true }), null);
	assert.equal(
		buildDoc({ id: '   ', title: 'Blank id' }, { fetchFullContent: true }),
		null,
	);
});

Deno.test('buildDoc omits timestamps Gety would reject', () => {
	const doc = buildDoc({
		id: 'x',
		title: 'T',
		created_at: 'not a date',
		updated_at: '',
	}, { fetchFullContent: true });
	assert.ok(doc);
	assert.equal('doc_updated_at' in doc, false);
	assert.equal(metadataOf(doc).created_at, undefined);
});

Deno.test('buildDoc tolerates unexpected API field types', () => {
	const doc = buildDoc({
		id: 'x',
		title: 'T',
		author: 42 as unknown as string,
		tags: 'not-a-list' as unknown as unknown[],
		word_count: 'many' as unknown as number,
		reading_progress: Number.NaN,
		location: null,
	}, { fetchFullContent: true });
	assert.ok(doc);
	const metadata = metadataOf(doc);
	assert.equal(metadata.author, undefined);
	assert.equal(metadata.tags, undefined);
	assert.equal(metadata.word_count, undefined);
	assert.equal(metadata.reading_progress, undefined);
	assert.equal(metadata.location, undefined);
});

Deno.test('documentKind classifies by category and parent', () => {
	assert.equal(documentKind({ category: 'article' }), 'document');
	assert.equal(documentKind({ category: 'HIGHLIGHT' }), 'highlight');
	assert.equal(documentKind({ category: 'note' }), 'note');
	assert.equal(documentKind({ category: 'pdf', parent_id: 'p' }), 'highlight');
	assert.equal(documentKind({}), 'document');
});

Deno.test('isInScope applies the feed and highlight filters', () => {
	const filter = { includeHighlights: false, includeFeed: false };
	assert.equal(isInScope({ category: 'article' }, filter), true);
	assert.equal(
		isInScope({ category: 'article', location: 'feed' }, filter),
		false,
	);
	assert.equal(isInScope({ category: 'highlight' }, filter), false);
	assert.equal(isInScope({ category: 'note' }, filter), false);

	const everything = { includeHighlights: true, includeFeed: true };
	assert.equal(
		isInScope({ category: 'article', location: 'feed' }, everything),
		true,
	);
	assert.equal(isInScope({ category: 'highlight' }, everything), true);
});

Deno.test('scopeSignature changes only with scope-affecting flags', () => {
	const base = { includeHighlights: true, includeFeed: false };
	assert.equal(scopeSignature(base), 'highlights=true;feed=false;books=false');
	assert.notEqual(
		scopeSignature(base),
		scopeSignature({ ...base, includeFeed: true }),
	);
	assert.notEqual(
		scopeSignature(base),
		scopeSignature({ ...base, includeHighlights: false }),
	);
});

Deno.test('overlapCursor rewinds the watermark', () => {
	assert.equal(
		overlapCursor('2026-02-02T00:00:00.000Z'),
		'2026-02-01T23:55:00.000Z',
	);
	assert.equal(
		overlapCursor('2026-02-02T00:00:00.000Z', 0),
		'2026-02-02T00:00:00.000Z',
	);
	assert.equal(overlapCursor('garbage'), 'garbage');
});

Deno.test('readerUrl builds the canonical Reader link', () => {
	assert.equal(
		readerUrl('01abc'),
		'https://read.readwise.io/read/01abc',
	);
	assert.equal(
		readerUrl('a b/c'),
		'https://read.readwise.io/read/a%20b%2Fc',
	);
});

Deno.test('tagList reads both tag shapes Reader returns', () => {
	assert.deepEqual(tagList({ a: {}, b: {} }), ['a', 'b']);
	assert.deepEqual(tagList(['a', ' b ', '']), ['a', 'b']);
	assert.deepEqual(tagList(null), []);
	assert.deepEqual(tagList({}), []);
});

Deno.test('rfc3339 accepts offsets and rejects everything else', () => {
	assert.equal(
		rfc3339('2022-12-13T20:37:42.544298+00:00'),
		'2022-12-13T20:37:42.544298+00:00',
	);
	assert.equal(rfc3339(''), null);
	assert.equal(rfc3339('yesterday'), null);
	assert.equal(rfc3339(1234), null);
	assert.equal(rfc3339(null), null);
});

Deno.test('buildDoc falls back to content when a document has no html', () => {
	// Saved tweets, short emails, and imports whose readability pass failed come
	// back with the body in `content` and no `html_content` at all; dropping it
	// would index a title and nothing else.
	const doc = buildDoc({
		id: '01tweet',
		category: 'tweet',
		content: 'Just shipped a connector.',
		html_content: null,
		summary: 'A summary that should not win',
	}, { fetchFullContent: true }) as {
		content?: string;
		content_format?: string;
	};

	assert.equal(
		doc.content,
		'> **AI summary**\n>\n> A summary that should not win\n\n---\n\n' +
			'Just shipped a connector.',
	);
	assert.equal(doc.content_format, 'markdown');
});

Deno.test('buildDoc converts html found in content to markdown', () => {
	const doc = buildDoc({
		id: '01note',
		category: 'note',
		content: '<p>Hello <strong>world</strong></p>',
	}, { fetchFullContent: true }) as {
		content?: string;
		content_format?: string;
	};

	assert.equal(doc.content, 'Hello **world**');
	assert.equal(doc.content_format, 'markdown');
});

Deno.test('buildDoc copies the parent title onto a highlight', () => {
	const doc = buildDoc(
		{
			id: 'hl-1',
			category: 'highlight',
			parent_id: 'doc-1',
			content: 'A line',
		},
		{ fetchFullContent: true },
		{ title: 'The Book', author: 'An Author' },
	);
	assert.equal(metadataOf(doc ?? {}).parent_title, 'The Book');
});

Deno.test('buildDoc ignores a parent title for a top-level document', () => {
	// Only a child document has a parent to name; an article is its own title.
	const doc = buildDoc(
		{
			id: 'doc-1',
			title: 'An Article',
			category: 'article',
		},
		{ fetchFullContent: true },
		{ title: 'Some Feed' },
	);
	assert.equal(metadataOf(doc ?? {}).parent_title, undefined);
});

Deno.test('buildBookHighlight keeps the passage, note, and book title', () => {
	const doc = buildBookHighlight({
		id: 4242,
		text: 'Example highlight text',
		note: 'Chapter 2',
		location: 412,
		highlighted_at: '2026-01-02T03:04:05Z',
		url: 'https://readwise.io/open/4242',
		tags: [{ name: 'sample-tag' }],
	}, {
		title: 'The Example Book',
		author: 'Alex Example',
		category: 'books',
		source: 'kindle',
	});

	assert.ok(doc != null);
	assert.equal(doc.id, bookHighlightId(4242));
	assert.equal(doc.doc_type, 'readwise_reader:book_highlight');
	assert.equal(doc.title, 'Example highlight text');
	assert.equal(
		doc.content,
		'Example highlight text\n\n— **Alex Example**, *The Example Book*\n\nChapter 2',
	);
	assert.equal(doc.content_format, 'plaintext');
	assert.equal(doc.doc_updated_at, '2026-01-02T03:04:05Z');
	const metadata = metadataOf(doc);
	assert.equal(metadata.parent_title, 'The Example Book');
	assert.equal(metadata.author, 'Alex Example');
	assert.equal(metadata.url, 'https://readwise.io/open/4242');
	assert.equal(metadata.tags, 'sample-tag');
	assert.equal(metadata.highlight_location, 412);
	assert.equal(metadata.readwise_id, '4242');
});

Deno.test('bookHighlightId is ULID shaped and never collides with Reader ids', () => {
	assert.match(bookHighlightId(1), /^RW2[0-9A-F]{23}$/);
	assert.equal(bookHighlightId(1), bookHighlightId(1));
	assert.notEqual(bookHighlightId(1), bookHighlightId(2));
	assert.equal(bookHighlightId(1).length, 26);
});

Deno.test('buildDoc caps a document at the configured size', () => {
	const doc = buildDoc(
		{
			id: '01big',
			title: 'A big one',
			html_content: `<p>${'word '.repeat(4000)}</p>`,
		},
		{ fetchFullContent: true, maxContentBytes: 4 * 1024 },
	);
	assert.ok(doc);
	const content = doc.content ?? '';
	assert.ok(content.length <= 4 * 1024 + 60, `kept ${content.length} chars`);
	assert.match(content, /\[readwise_reader: document truncated at 4 KB\]$/);
});

Deno.test('buildDoc derives the reading status from progress and location', () => {
	const status = (doc: Record<string, unknown>): unknown =>
		metadataOf(
			buildDoc({ id: '01s', title: 'T', ...doc }, { fetchFullContent: true }) ??
				{},
		).read_status;

	assert.equal(status({ reading_progress: 0 }), 'unread');
	assert.equal(status({ reading_progress: 0.4 }), 'reading');
	assert.equal(status({ reading_progress: 1 }), 'read');
	// `archive` is where a finished document goes; progress is not always set.
	assert.equal(status({ location: 'archive' }), 'read');
	// `reading_progress` is absent on many imports: no status beats a wrong one.
	assert.equal(status({ location: 'later' }), undefined);
});

Deno.test('buildDoc attributes a highlight to its parent author', () => {
	const doc = buildDoc(
		{
			id: 'hl-9',
			category: 'highlight',
			parent_id: '01abc',
			content: 'A line',
		},
		{ fetchFullContent: true },
		{ title: 'The Book', author: 'An Author' },
	);
	assert.ok(doc);
	const metadata = metadataOf(doc);
	assert.equal(metadata.parent_title, 'The Book');
	assert.equal(metadata.parent_author, 'An Author');
	assert.match(doc.content ?? '', /— \*\*An Author\*\*, \*The Book\*$/);
});
