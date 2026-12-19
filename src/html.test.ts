import assert from 'node:assert/strict';
import {
	decodeEntities,
	formatTimestamp,
	hasTranscriptLines,
	htmlToMarkdown,
	stripNoise,
} from './html.ts';

Deno.test('htmlToMarkdown renders headings, paragraphs and inline emphasis', () => {
	const markdown = htmlToMarkdown(
		'<h1>Title</h1><p>Hello <strong>world</strong> and <em>friends</em>.</p>',
	);
	assert.equal(markdown, '# Title\n\nHello **world** and *friends*.');
});

Deno.test('htmlToMarkdown keeps links and decodes their href', () => {
	const markdown = htmlToMarkdown(
		'<p>See <a href="https://example.com/a?b=1&amp;c=2">the docs</a>.</p>',
	);
	assert.equal(
		markdown,
		'See [the docs](https://example.com/a?b=1&c=2).',
	);
});

Deno.test('htmlToMarkdown drops anchor-only links but keeps their text', () => {
	const markdown = htmlToMarkdown('<p>Jump to <a href="#s1">section</a>.</p>');
	assert.equal(markdown, 'Jump to section.');
});

Deno.test('htmlToMarkdown renders unordered and ordered lists', () => {
	assert.equal(
		htmlToMarkdown('<ul><li>One</li><li>Two</li></ul>'),
		'- One\n- Two',
	);
	assert.equal(
		htmlToMarkdown('<ol><li>First</li><li>Second</li></ol>'),
		'1. First\n2. Second',
	);
});

Deno.test('htmlToMarkdown indents nested lists', () => {
	const markdown = htmlToMarkdown(
		'<ul><li>A<ul><li>B</li></ul></li></ul>',
	);
	assert.equal(markdown, '- A\n  - B');
});

Deno.test('htmlToMarkdown fences code blocks with their language', () => {
	const markdown = htmlToMarkdown(
		'<pre><code class="language-python">def f():\n    return 1\n</code></pre>',
	);
	assert.equal(markdown, '```python\ndef f():\n    return 1\n```');
});

Deno.test('htmlToMarkdown keeps code block indentation intact', () => {
	const markdown = htmlToMarkdown(
		'<pre><code>a\n    b\n        c</code></pre>',
	);
	assert.equal(markdown, '```\na\n    b\n        c\n```');
});

Deno.test('htmlToMarkdown prefixes blockquotes', () => {
	const markdown = htmlToMarkdown(
		'<blockquote><p>Quoted text</p></blockquote>',
	);
	assert.equal(markdown, '> Quoted text');
});

Deno.test('htmlToMarkdown renders a table with a header row', () => {
	const markdown = htmlToMarkdown(
		'<table><thead><tr><th>Name</th><th>Age</th></tr></thead>' +
			'<tbody><tr><td>Ada</td><td>36</td></tr></tbody></table>',
	);
	assert.equal(
		markdown,
		'| Name | Age |\n| --- | --- |\n| Ada | 36 |',
	);
});

Deno.test('htmlToMarkdown escapes pipes inside table cells', () => {
	const markdown = htmlToMarkdown(
		'<table><tr><th>A</th></tr><tr><td>x | y</td></tr></table>',
	);
	assert.equal(markdown, '| A |\n| --- |\n| x \\| y |');
});

Deno.test('htmlToMarkdown decodes named and numeric entities', () => {
	const markdown = htmlToMarkdown(
		'<p>Tom &amp; Jerry &mdash; 5 &lt; 6 &#8212; caf&eacute;</p>',
	);
	assert.equal(markdown, 'Tom & Jerry \u2014 5 < 6 \u2014 caf\u00e9');
});

Deno.test('htmlToMarkdown strips scripts and styles', () => {
	const markdown = htmlToMarkdown(
		'<p>Keep</p><script>var x = 1;</script><style>.a { color: red }</style>',
	);
	assert.equal(markdown, 'Keep');
});

Deno.test('htmlToMarkdown removes a full document head', () => {
	const markdown = htmlToMarkdown(
		'<html><head><title>T</title><meta charset="utf-8"></head>' +
			'<body><p>Body text</p></body></html>',
	);
	assert.equal(markdown, 'Body text');
});

Deno.test('htmlToMarkdown turns br into a hard line break', () => {
	const markdown = htmlToMarkdown('<div>Line one<br>Line two</div>');
	assert.equal(markdown, 'Line one\\\nLine two');
});

Deno.test('htmlToMarkdown passes plain text through unchanged', () => {
	assert.equal(htmlToMarkdown('Just plain text'), 'Just plain text');
});

Deno.test('htmlToMarkdown handles empty and non-string input', () => {
	assert.equal(htmlToMarkdown(''), '');
	assert.equal(htmlToMarkdown('   '), '');
	assert.equal(htmlToMarkdown(undefined as unknown as string), '');
});

Deno.test('htmlToMarkdown falls back to stripped text when nothing renders', () => {
	// Only a horizontal rule would render, so the fallback supplies the words.
	const markdown = htmlToMarkdown('<span>Word</span>');
	assert.equal(markdown, 'Word');
});

Deno.test('decodeEntities leaves unknown entities untouched', () => {
	assert.equal(decodeEntities('&notarealentity;'), '&notarealentity;');
	assert.equal(decodeEntities('&amp;'), '&');
	assert.equal(decodeEntities('&#65;&#x42;'), 'AB');
});

Deno.test('stripNoise removes comments', () => {
	assert.equal(stripNoise('<p>a<!-- hidden -->b</p>'), '<p>a b</p>');
});

Deno.test('htmlToMarkdown keeps emphasis delimiters off whitespace', () => {
	// CommonMark does not open or close emphasis next to a space, so a naive
	// `** word **` would render as literal asterisks.
	assert.equal(
		htmlToMarkdown('<p>a <strong> b </strong>c</p>'),
		'a **b** c',
	);
	assert.equal(
		htmlToMarkdown('<p><strong> padded </strong></p>'),
		'**padded**',
	);
});

Deno.test('htmlToMarkdown drops empty emphasis instead of a stray marker', () => {
	assert.equal(htmlToMarkdown('<p>before <em></em> after</p>'), 'before after');
});

Deno.test('htmlToMarkdown balances brackets when anchors are malformed', () => {
	// A missing close tag must not leave the next link's href attached to the
	// previous one, or the whole paragraph renders as broken markup.
	assert.equal(
		htmlToMarkdown('<p><a href="u1">one <a href="u2">two</a>'),
		'[one [two](u2)](u1)',
	);
	// A close without an open is dropped rather than emitting a bare `](...)`.
	assert.equal(htmlToMarkdown('<p>text</a> more</p>'), 'text more');
});

Deno.test('htmlToMarkdown keeps YouTube transcript timestamps on their own line', () => {
	const html = '<p><span data-timestamp="0">Hello</span>' +
		'<span data-timestamp="61.5">World</span></p>';
	assert.equal(htmlToMarkdown(html), '[00:00] Hello\n[01:01] World');
});

Deno.test('formatTimestamp accepts seconds and written times', () => {
	assert.equal(formatTimestamp('0'), '00:00');
	assert.equal(formatTimestamp('61.5'), '01:01');
	assert.equal(formatTimestamp('3599'), '59:59');
	assert.equal(formatTimestamp('3600'), '1:00:00');
	assert.equal(formatTimestamp('1:02'), '1:02');
	assert.equal(formatTimestamp(''), null);
	assert.equal(formatTimestamp('soon'), null);
});

Deno.test('htmlToMarkdown keeps an image with its alt text', () => {
	// Dropping the tag loses the illustration, the PDF cover, and the screenshot
	// a highlight was drawn around; keeping alt keeps the text searchable.
	assert.equal(
		htmlToMarkdown('<p>see <img src="https://x.test/a.png" alt="a chart"></p>'),
		'see ![a chart](https://x.test/a.png)',
	);
});

Deno.test('htmlToMarkdown skips tracking pixels', () => {
	assert.equal(
		htmlToMarkdown(
			'<p>hi<img src="https://x.test/p.gif" width="1" height="1"></p>',
		),
		'hi',
	);
});

Deno.test('htmlToMarkdown describes an image without a source', () => {
	assert.equal(
		htmlToMarkdown('<p><img alt="a chart"></p>'),
		'*[a chart]*',
	);
});

Deno.test('htmlToMarkdown merges transcript captions inside one window', () => {
	const html = `<div>
		<p><span data-timestamp="0">hello</span></p>
		<p><span data-timestamp="12">world</span></p>
		<p><span data-timestamp="25">again</span></p>
		<p><span data-timestamp="61">later</span></p>
	</div>`;
	// Captions 12s and 25s in belong to the opening window; 61s starts a new one.
	assert.equal(
		htmlToMarkdown(html).split('\n').filter((line) => line !== '').join('\n'),
		'[00:00] hello world again\n[01:01] later',
	);
});

Deno.test('stripNoise ignores self-closing noise tags instead of eating the article', () => {
	// A self-closing <svg/> in the header used to be treated as an opening tag
	// and swallow everything up to the footer's </svg>.
	const html = '<header><svg class="logo" /></header>' +
		'<article><p>Crucial paragraph.</p></article>' +
		'<footer><svg><path /></svg></footer>';
	assert.equal(stripNoise(html).includes('Crucial paragraph.'), true);
	assert.equal(htmlToMarkdown(html), 'Crucial paragraph.');
	assert.equal(
		htmlToMarkdown(
			'<p>Before</p><script src="analytics.js" /><p>After</p>',
		),
		'Before\n\nAfter',
	);
});

Deno.test('htmlToMarkdown pre-trims oversized HTML at a tag boundary', () => {
	const html = '<p>first paragraph</p>'.repeat(50) + '<p>LAST_MARKER</p>';
	const markdown = htmlToMarkdown(html, 120);
	assert.equal(markdown.includes('LAST_MARKER'), false);
	assert.match(markdown, /first paragraph/);
	assert.equal(markdown.includes('<p'), false);
});

Deno.test('hasTranscriptLines only triggers on line-leading timestamps', () => {
	assert.equal(
		hasTranscriptLines('See [the talk](https://example.com)'),
		false,
	);
	assert.equal(hasTranscriptLines('clips [1:05] here'), false);
	assert.equal(hasTranscriptLines('intro\n[01:01] caption'), true);
	assert.equal(hasTranscriptLines('[1:02:03] caption'), true);
});
