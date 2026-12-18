/**
 * One-off diagnostic for the Readwise Reader connector.
 *
 * The connector cannot tell, from the outside, whether the v3 list endpoint
 * simply has no passage text for highlights or whether the connector is failing
 * to read a field that is there. This script prints what the API actually
 * returns, so the enrichment path is chosen from data instead of inference.
 *
 * Usage:
 *   deno run -A --env-file=.env dev/probe.ts
 *   GETY_CONFIG_TOKEN=<token> deno run -A dev/probe.ts
 *
 * It only issues GET requests and never modifies your Reader library.
 */

const API = 'https://readwise.io/api/v3';
const API_V2 = 'https://readwise.io/api/v2';
const ACCESS_TOKEN_URL = 'https://readwise.io/access_token';
/** Reader allows 20 requests/minute per token. */
const REQUEST_GAP_MS = 3_200;

/** Fields that could plausibly carry a highlight's passage. */
const PASSAGE_CANDIDATES = [
	'title',
	'notes',
	'summary',
	'content',
	'text',
	'html_content',
	'highlight_location',
	'highlight_offset',
];

const token = (Deno.env.get('GETY_CONFIG_TOKEN') ?? Deno.env.get('TOKEN') ?? '')
	.trim();

if (token === '') {
	console.error(
		`No token found. Put your token in .env as GETY_CONFIG_TOKEN, or export it.\n` +
			`Create one at ${ACCESS_TOKEN_URL}.`,
	);
	Deno.exit(1);
}

let lastRequestAt = 0;

async function getUrl(url: string): Promise<Record<string, unknown>> {
	const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
	if (wait > 0) {
		await new Promise((resolve) => setTimeout(resolve, wait));
	}
	lastRequestAt = Date.now();

	const response = await fetch(url, {
		headers: {
			Authorization: `Token ${token}`,
			Accept: 'application/json',
		},
	});
	if (!response.ok) {
		const body = await response.text().catch(() => '');
		throw new Error(
			`GET ${url} -> HTTP ${response.status}: ${body.slice(0, 300)}`,
		);
	}
	return await response.json() as Record<string, unknown>;
}

async function get(path: string): Promise<Record<string, unknown>> {
	return await getUrl(`${API}${path}`);
}

async function getV2(path: string): Promise<Record<string, unknown>> {
	return await getUrl(`${API_V2}${path}`);
}

function records(page: Record<string, unknown>): Record<string, unknown>[] {
	const results = page.results;
	if (!Array.isArray(results)) {
		return [];
	}
	return results.filter((item): item is Record<string, unknown> =>
		item != null && typeof item === 'object'
	);
}

function isEmpty(value: unknown): boolean {
	if (value == null) return true;
	if (typeof value === 'string') return value.trim() === '';
	if (Array.isArray(value)) return value.length === 0;
	return false;
}

function preview(value: unknown, limit = 160): string {
	if (value == null) return String(value);
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length <= limit ? flat : `${flat.slice(0, limit)}\u2026`;
}

function section(title: string): void {
	console.log(`\n=== ${title} ===`);
}

section('Library composition');
const total = await get('/list/?limit=1');
console.log('count (all documents):', total.count);

const categories = [
	'article',
	'email',
	'rss',
	'highlight',
	'note',
	'pdf',
	'epub',
	'tweet',
	'video',
];
for (const category of categories) {
	const page = await get(`/list/?category=${category}&limit=1`);
	const count = page.count;
	if (typeof count === 'number' && count > 0) {
		console.log(`  ${category}: ${count}`);
	}
}

section('Highlight documents (category=highlight, withHtmlContent=true)');
const highlightPage = await get(
	'/list/?category=highlight&limit=25&withHtmlContent=true',
);
const highlights = records(highlightPage);
console.log('sampled:', highlights.length);

if (highlights.length === 0) {
	console.log('no highlight documents returned');
} else {
	const keys = new Set<string>();
	for (const doc of highlights) {
		for (const key of Object.keys(doc)) {
			keys.add(key);
		}
	}
	console.log('\nfield presence across the sample (non-empty / sampled):');
	for (const key of [...keys].sort()) {
		const filled = highlights.filter((doc) => !isEmpty(doc[key])).length;
		const marker = PASSAGE_CANDIDATES.includes(key)
			? ' <- passage candidate'
			: '';
		console.log(`  ${key}: ${filled}/${highlights.length}${marker}`);
	}

	for (const key of PASSAGE_CANDIDATES) {
		if (!keys.has(key)) {
			console.log(`  (field absent entirely: ${key})`);
		}
	}

	const withTitle = highlights.find((doc) => !isEmpty(doc.title));
	const withAnyText = highlights.find((doc) =>
		!isEmpty(doc.content) || !isEmpty(doc.text) || !isEmpty(doc.html_content)
	);

	console.log('\nfirst highlight, id/url/parent:');
	const sample = withTitle ?? highlights[0];
	console.log('  id:', preview(sample.id, 60));
	console.log('  url:', preview(sample.url));
	console.log('  parent_id:', preview(sample.parent_id, 60));
	console.log('  title:', preview(sample.title));
	console.log('  notes:', preview(sample.notes));
	console.log('  highlight_location:', preview(sample.highlight_location));
	console.log('  highlight_offset:', preview(sample.highlight_offset));

	console.log('\nthe same document, full field dump (values truncated):');
	for (const [key, value] of Object.entries(sample)) {
		console.log(`  ${key} = ${preview(value, 200)}`);
	}

	if (withTitle != null) {
		console.log(
			'\na highlight that DOES have a title:',
			preview(withTitle.title),
		);
	} else {
		console.log('\nno sampled highlight has a title');
	}
	if (withAnyText != null) {
		console.log(
			'a highlight that DOES have body text:',
			preview(
				withAnyText.content ?? withAnyText.text ?? withAnyText.html_content,
			),
		);
	} else {
		console.log(
			'no sampled highlight has content/text/html_content: ' +
				'the list endpoint does not return the passage',
		);
	}
}

section('Note documents (category=note, withHtmlContent=true)');
const notePage = await get('/list/?category=note&limit=5&withHtmlContent=true');
const notes = records(notePage);
console.log('sampled:', notes.length);
for (const doc of notes.slice(0, 3)) {
	console.log(
		`  id=${preview(doc.id, 30)} title=${preview(doc.title, 40)} ` +
			`notes=${preview(doc.notes, 60)} parent=${preview(doc.parent_id, 30)}`,
	);
}

section('v2 highlights with the same token');
try {
	const page = await getV2('/highlights/?page_size=5');
	console.log('GET /api/v2/highlights/ works with this token');
	console.log('count:', page.count);
	const items = records(page);
	console.log('sampled:', items.length);
	for (const item of items.slice(0, 3)) {
		console.log(
			`  id=${preview(item.id, 20)} book_id=${preview(item.book_id, 20)}`,
		);
		console.log(`    text   = ${preview(item.text, 140)}`);
		console.log(`    note   = ${preview(item.note, 60)}`);
		console.log(`    url    = ${preview(item.url, 90)}`);
		console.log(
			`    created= ${preview(item.created_at, 40)} updated= ${
				preview(item.updated_at, 40)
			}`,
		);
	}
} catch (error) {
	console.log('GET /api/v2/highlights/ with this token failed:');
	console.log(String(error).slice(0, 300));
}

section('Verdict');
console.log(
	[
		'If no highlight above carries content/text/html_content, the v3 list',
		'endpoint genuinely omits the passage and the connector needs another',
		'source (v2 highlights, or slicing the parent via highlight_location).',
	].join('\n'),
);
