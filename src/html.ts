/**
 * A small, dependency-free HTML to Markdown converter.
 *
 * Reader returns a document's full text as `html_content`. Gety previews and
 * indexes `markdown` content natively, so the goal here is readable Markdown
 * with the article's words intact rather than a byte-exact HTML translation.
 * Anything it does not understand is dropped rather than turned into noise.
 */

const BLOCK_TAGS = new Set([
	'address',
	'article',
	'aside',
	'blockquote',
	'dd',
	'div',
	'dl',
	'dt',
	'fieldset',
	'figcaption',
	'figure',
	'footer',
	'form',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'header',
	'hr',
	'li',
	'main',
	'nav',
	'ol',
	'p',
	'pre',
	'section',
	'table',
	'ul',
]);

/** Elements whose entire subtree is markup or navigation, never article text. */
const DROPPED_ELEMENTS = [
	'script',
	'style',
	'head',
	'noscript',
	'template',
	'svg',
	'iframe',
	'object',
	'embed',
	'canvas',
];

const ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
	ensp: ' ',
	emsp: ' ',
	thinsp: ' ',
	shy: '',
	mdash: '\u2014',
	ndash: '\u2013',
	hellip: '\u2026',
	lsquo: '\u2018',
	rsquo: '\u2019',
	ldquo: '\u201c',
	rdquo: '\u201d',
	sbquo: '\u201a',
	laquo: '\u00ab',
	raquo: '\u00bb',
	bull: '\u2022',
	middot: '\u00b7',
	dagger: '\u2020',
	copy: '\u00a9',
	reg: '\u00ae',
	trade: '\u2122',
	deg: '\u00b0',
	times: '\u00d7',
	divide: '\u00f7',
	plusmn: '\u00b1',
	frac12: '\u00bd',
	frac14: '\u00bc',
	frac34: '\u00be',
	sup2: '\u00b2',
	sup3: '\u00b3',
	le: '\u2264',
	ge: '\u2265',
	ne: '\u2260',
	minus: '\u2212',
	prime: '\u2032',
	euro: '\u20ac',
	pound: '\u00a3',
	yen: '\u00a5',
	cent: '\u00a2',
	sect: '\u00a7',
	para: '\u00b6',
	aacute: '\u00e1',
	agrave: '\u00e0',
	acirc: '\u00e2',
	auml: '\u00e4',
	aring: '\u00e5',
	atilde: '\u00e3',
	ccedil: '\u00e7',
	eacute: '\u00e9',
	egrave: '\u00e8',
	ecirc: '\u00ea',
	euml: '\u00eb',
	iacute: '\u00ed',
	igrave: '\u00ec',
	icirc: '\u00ee',
	iuml: '\u00ef',
	ntilde: '\u00f1',
	oacute: '\u00f3',
	ograve: '\u00f2',
	ocirc: '\u00f4',
	ouml: '\u00f6',
	otilde: '\u00f5',
	oslash: '\u00f8',
	uacute: '\u00fa',
	ugrave: '\u00f9',
	ucirc: '\u00fb',
	uuml: '\u00fc',
	yacute: '\u00fd',
	szlig: '\u00df',
	AElig: '\u00c6',
	aelig: '\u00e6',
	Oslash: '\u00d8',
};

export function decodeEntities(value: string): string {
	return value.replace(
		/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g,
		(match: string, body: string): string => {
			if (body.startsWith('#')) {
				const hex = body[1] === 'x' || body[1] === 'X';
				const digits = hex ? body.slice(2) : body.slice(1);
				const code = Number.parseInt(digits, hex ? 16 : 10);
				if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
					return match;
				}
				try {
					return String.fromCodePoint(code);
				} catch {
					return match;
				}
			}
			const named = ENTITIES[body] ?? ENTITIES[body.toLowerCase()];
			return named ?? match;
		},
	);
}

/** Removes comments and subtrees that never contain article text. */
export function stripNoise(html: string): string {
	const names = DROPPED_ELEMENTS.join('|');
	const attributes = `(?:[^>"']|"[^"]*"|'[^']*')*`;
	// A self-closing noise tag (a header logo `<svg/>`, an analytics
	// `<script .../>`) has no subtree to remove. Leaving it in place makes the
	// paired pattern below treat it as an opening tag and swallow everything up
	// to the next matching closing tag, which is often the footer's.
	const selfClosing = new RegExp(`<(?:${names})\\b${attributes}\\/>`, 'gi');
	const paired = new RegExp(
		`<(${names})\\b${attributes}(?<!\\/)>[\\s\\S]*?<\\/\\1\\s*>`,
		'gi',
	);
	return html
		.replace(selfClosing, ' ')
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(paired, ' ');
}

/**
 * Tags are matched with quoted attribute values so a `>` inside an attribute
 * does not end the tag early. Text runs are matched as everything up to `<`.
 */
const TOKEN_PATTERN = /<(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g;
const TAG_PATTERN = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*?)\/?>$/;

type ListFrame = {
	ordered: boolean;
	index: number;
};

type TableState = {
	rows: string[][];
	row: string[] | null;
	cell: string | null;
};

/**
 * Formats a transcript timestamp as `MM:SS` (or `HH:MM:SS` past an hour).
 *
 * Reader's `data-timestamp` is seconds since the start of the video, sometimes
 * fractional. A value that already looks formatted is passed through untouched.
 */
export function formatTimestamp(raw: string): string | null {
	const value = raw.trim();
	if (value === '') return null;
	if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(value)) return value;
	const seconds = Number(value);
	if (!Number.isFinite(seconds) || seconds < 0) return null;
	const total = Math.floor(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const rest = total % 60;
	const mm = String(minutes).padStart(2, '0');
	const ss = String(rest).padStart(2, '0');
	return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Captions closer together than this are merged into one transcript line. */
export const TRANSCRIPT_CADENCE_SECONDS = 30;

/**
 * Seconds since the start of a transcript's video.
 *
 * `formatTimestamp` accepts both `83.5` and an already formatted `01:23`, so the
 * numeric form is parsed here and the formatted form is read back into seconds.
 */
export function timestampSeconds(raw: string): number | null {
	const value = raw.trim();
	if (value === '') return null;
	const parts = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(value);
	if (parts != null) {
		const first = Number(parts[1]);
		const second = Number(parts[2]);
		const third = parts[3] == null ? null : Number(parts[3]);
		return third == null
			? first * 60 + second
			: first * 3600 + second * 60 + third;
	}
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * Joins transcript captions that fall inside the same window into one line.
 *
 * Reader emits one timestamped span per caption, and a caption is two or three
 * words: indexed verbatim, a five-minute video becomes a thousand one-line
 * documents-worth of noise, and every window boundary splits a sentence in half.
 * Captions within `TRANSCRIPT_CADENCE_SECONDS` are glued back together under the
 * timestamp of the first one, which is roughly what a reader wants to see.
 */
export function mergeTranscriptLines(
	markdown: string,
	cadenceSeconds = TRANSCRIPT_CADENCE_SECONDS,
): string {
	const lines = markdown.split('\n');
	const out: string[] = [];
	let pendingBlank = 0;
	/** Seconds of the caption that opened the line being accumulated. */
	let anchor: number | null = null;

	const stampOf = (line: string): { seconds: number; rest: string } | null => {
		const match = /^\[(\d{1,3}:\d{2}(?::\d{2})?)\]\s*(.*)$/.exec(line);
		if (match == null) return null;
		const seconds = timestampSeconds(match[1]);
		return seconds == null ? null : { seconds, rest: match[2] };
	};

	for (const line of lines) {
		if (line.trim() === '') {
			pendingBlank += 1;
			continue;
		}
		const stamp = stampOf(line);
		const joins = stamp != null && anchor != null &&
			stamp.seconds - anchor <= cadenceSeconds;
		if (joins && stamp != null) {
			const last = out.length - 1;
			const text = stamp.rest.trim();
			if (text !== '') {
				out[last] = out[last].endsWith(' ') || text === ''
					? `${out[last]}${text}`
					: `${out[last]} ${text}`;
			}
			pendingBlank = 0;
			continue;
		}
		if (pendingBlank > 0 && out.length > 0) {
			out.push('');
			pendingBlank = 0;
		}
		out.push(line);
		anchor = stamp?.seconds ?? null;
	}

	return out.join('\n');
}

/**
 * Trims cleaned HTML to a code-unit budget without cutting inside a tag, so an
 * oversized EPUB/PDF is not fully tokenised only to be capped afterwards.
 */
function trimHtmlAtTagBoundary(html: string, maxChars: number): string {
	if (html.length <= maxChars) {
		return html;
	}
	const lastOpen = html.lastIndexOf('<', maxChars - 1);
	const lastClose = html.lastIndexOf('>', maxChars - 1);
	if (lastOpen > lastClose) {
		// The budget falls inside a tag: stop after the previous complete tag
		// rather than handing the tokenizer a broken opening tag.
		return lastClose > 0
			? html.slice(0, lastClose + 1)
			: html.slice(0, maxChars);
	}
	return html.slice(0, maxChars);
}

/**
 * Whether the Markdown looks like a transcript: at least one line begins with a
 * bracketed `MM:SS` (or `HH:MM:SS`) timestamp. A plain link `](` or an inline
 * `[1:05]` mention is not one and should not pay for the merging pass.
 */
export function hasTranscriptLines(markdown: string): boolean {
	return /^\[\d{1,3}:\d{2}(?::\d{2})?\]/m.test(markdown);
}

export function htmlToMarkdown(html: string, maxHtmlChars?: number): string {
	if (typeof html !== 'string' || html.trim() === '') {
		return '';
	}

	const chunks: string[] = [];
	let atLineStart = true;
	let quoteDepth = 0;
	const lists: ListFrame[] = [];
	let table: TableState | null = null;
	let inPre = false;
	let preBuffer = '';
	let preLanguage = '';
	/** Open links, innermost last: malformed markup must not unbalance brackets. */
	const linkHrefs: string[] = [];
	/**
	 * An emphasis marker that has been opened but not yet written, because a
	 * delimiter next to whitespace is not emphasis in CommonMark: it has to wait
	 * for the first word inside the element.
	 */
	let pendingMarker: string | null = null;
	/** Open elements that carry a `data-timestamp`, innermost last. */
	const timestampTags: string[] = [];

	/** Routes text into the cell being collected while a table is open. */
	const appendToCell = (text: string): boolean => {
		if (table == null || table.cell == null) {
			return false;
		}
		table.cell += text;
		return true;
	};

	const emit = (text: string): void => {
		if (text === '') return;
		if (appendToCell(text)) return;
		if (atLineStart) {
			chunks.push('> '.repeat(quoteDepth));
			atLineStart = false;
		}
		chunks.push(text);
	};

	/** True when the output already ends in a space a text run would repeat. */
	const endsWithSpace = (): boolean => {
		// A newline does not count: indentation after it is significant.
		if (table != null && table.cell != null) {
			return /[ \t]$/.test(table.cell);
		}
		const last = chunks[chunks.length - 1];
		return last != null && /[ \t]$/.test(last);
	};

	/**
	 * Writes text, letting an open emphasis marker jump over leading whitespace
	 * so the delimiter lands next to the word instead of after a space.
	 *
	 * Two text runs that meet at a single space (as with split inline markup) are
	 * collapsed to one, which is what a browser would have shown.
	 */
	const write = (text: string): void => {
		if (text === '') return;
		if (inPre) {
			emit(text);
			return;
		}
		if (pendingMarker != null) {
			let leading = /^[ \t]*/.exec(text)?.[0] ?? '';
			const rest = text.slice(leading.length);
			if (rest === '') {
				emit(leading);
				return;
			}
			if (leading !== '' && endsWithSpace()) {
				leading = '';
			}
			const marker = pendingMarker;
			pendingMarker = null;
			emit(leading);
			emit(marker);
			emit(rest);
			return;
		}
		if (text.startsWith(' ') && endsWithSpace()) {
			emit(text.replace(/^ +/, ''));
			return;
		}
		emit(text);
	};

	/**
	 * Turns an image into Markdown.
	 *
	 * Reader keeps the illustration of an article, the cover of a PDF, and the
	 * screenshot of a highlight in `src`, often pointing at its own asset store.
	 * Dropping the tag loses context that no amount of surrounding text restores,
	 * so the alt text and the URL are both kept; a caption becomes an italic
	 * placeholder because a broken link is worse than a description.
	 */
	const writeImage = (attrs: string): void => {
		const width = attributeOf(attrs, 'width');
		const height = attributeOf(attrs, 'height');
		if (width === '1' && height === '1') {
			// A tracking pixel: nothing a reader would ever want to see.
			return;
		}
		const alt = cleanAlt(
			attributeOf(attrs, 'alt') ?? attributeOf(attrs, 'title'),
		);
		const src = attributeOf(attrs, 'src') ?? attributeOf(attrs, 'data-src');
		if (src == null || src.trim() === '') {
			if (alt != null) {
				write(`*[${alt}]*`);
			}
			return;
		}
		const target = src.trim().replace(/\s+/g, '%20');
		write(alt == null ? `![](${target})` : `![${alt}](${target})`);
	};

	/** Keeps `alt` text on one line and out of the link's bracket syntax. */
	const cleanAlt = (value: string | null): string | null => {
		if (value == null) return null;
		const text = value.replace(/\s+/g, ' ').replace(/[\[\]]/g, '').trim();
		return text === '' ? null : text;
	};

	const startInline = (marker: string): void => {
		if (appendToCell(marker)) {
			return;
		}
		if (pendingMarker != null) {
			emit(pendingMarker);
		}
		pendingMarker = marker;
	};

	/** Removes trailing spaces from the last text run, returning them. */
	const trimTrailingSpaces = (): string => {
		if (table != null && table.cell != null) {
			const match = /[ \t]+$/.exec(table.cell);
			if (match == null) return '';
			table.cell = table.cell.slice(0, table.cell.length - match[0].length);
			return match[0];
		}
		const last = chunks.length - 1;
		if (last < 0) return '';
		const match = /[ \t]+$/.exec(chunks[last]);
		if (match == null) return '';
		chunks[last] = chunks[last].slice(0, chunks[last].length - match[0].length);
		if (chunks[last] === '') {
			chunks.pop();
		}
		return match[0];
	};

	/**
	 * Closes emphasis, moving any space that ended up inside it back out so the
	 * delimiters hug the text (`**word** `, never `**word **`).
	 */
	const endInline = (marker: string): void => {
		if (appendToCell(marker)) {
			return;
		}
		if (pendingMarker != null) {
			if (pendingMarker === marker) {
				// Nothing was emphasized at all: drop the empty marker.
				pendingMarker = null;
				return;
			}
			emit(pendingMarker);
			pendingMarker = null;
		}
		const spaces = trimTrailingSpaces();
		emit(marker);
		if (spaces !== '') {
			emit(spaces);
		}
	};

	const trailingNewlines = (): number => {
		let count = 0;
		for (let index = chunks.length - 1; index >= 0; index -= 1) {
			const chunk = chunks[index];
			let position = chunk.length - 1;
			while (position >= 0 && chunk[position] === '\n') {
				count += 1;
				position -= 1;
			}
			if (position >= 0) break;
		}
		return count;
	};

	/** Ends the current line. */
	const line = (): void => {
		if (appendToCell(' ')) return;
		if (trailingNewlines() < 1) {
			chunks.push('\n');
		}
		atLineStart = true;
	};

	/** Ends the current paragraph. */
	const blank = (): void => {
		if (appendToCell(' ')) return;
		const have = trailingNewlines();
		if (have < 2) {
			chunks.push('\n'.repeat(2 - have));
		}
		atLineStart = true;
	};

	const flushTable = (): void => {
		const current = table;
		table = null;
		if (current == null) return;

		if (current.row != null) {
			current.rows.push(current.row);
			current.row = null;
		}
		const rows = current.rows
			.map((row) => row.map((cell) => cell.replace(/\s+/g, ' ').trim()))
			.filter((row) => row.some((cell) => cell !== ''));
		if (rows.length === 0) return;

		const width = Math.max(...rows.map((row) => row.length));
		const normalized = rows.map((row) =>
			Array.from(
				{ length: width },
				(_, index) => (row[index] ?? '').replace(/\|/g, '\\|'),
			)
		);
		const [header, ...body] = normalized;

		blank();
		chunks.push(`| ${header.join(' | ')} |\n`);
		chunks.push(`| ${header.map(() => '---').join(' | ')} |\n`);
		for (const row of body) {
			chunks.push(`| ${row.join(' | ')} |\n`);
		}
		atLineStart = false;
		blank();
	};

	let cleaned = stripNoise(html);
	if (maxHtmlChars != null && cleaned.length > maxHtmlChars) {
		cleaned = trimHtmlAtTagBoundary(cleaned, maxHtmlChars);
	}
	const tokens = cleaned.match(TOKEN_PATTERN) ?? [];

	for (const token of tokens) {
		if (token.startsWith('<!--')) {
			continue;
		}

		if (!token.startsWith('<')) {
			const text = decodeEntities(token);
			if (inPre) {
				preBuffer += text;
			} else {
				write(text.replace(/\s+/g, ' '));
			}
			continue;
		}

		const match = TAG_PATTERN.exec(token);
		if (match == null) {
			continue;
		}
		const closing = match[1] === '/';
		const tag = match[2].toLowerCase();
		const attrs = match[3] ?? '';

		// Reader renders a YouTube transcript as one timestamped span per caption
		// line. Without the timestamp the captions run together into a wall of
		// text, so each one starts its own line and keeps its position in the
		// video, which is what a reader would have seen.
		if (!inPre && timestampTags.length === 0 && closing) {
			// Nothing to close.
		} else if (!inPre && closing && timestampTags.at(-1) === tag) {
			timestampTags.pop();
			if (timestampTags.length === 0) {
				line();
			}
		} else if (!inPre && !closing) {
			const stamp = formatTimestamp(attributeOf(attrs, 'data-timestamp') ?? '');
			if (stamp != null) {
				if (timestampTags.length === 0) {
					line();
				}
				write(`[${stamp}] `);
				timestampTags.push(tag);
			}
		}

		switch (tag) {
			case 'pre': {
				if (closing) {
					inPre = false;
					const code = preBuffer.replace(/^\n+|\n+$/g, '');
					if (code.trim() !== '') {
						blank();
						chunks.push(`\`\`\`${preLanguage}\n${code}\n\`\`\``);
						atLineStart = false;
						blank();
					}
					preBuffer = '';
					preLanguage = '';
				} else {
					blank();
					inPre = true;
					preBuffer = '';
				}
				break;
			}

			case 'code': {
				if (inPre) {
					if (!closing) {
						const language = /(?:^|[\s"'])language-([A-Za-z0-9_+#-]+)/.exec(
							attrs,
						);
						if (language != null) {
							preLanguage = language[1];
						}
					}
				} else {
					write('`');
				}
				break;
			}

			case 'br': {
				if (inPre) {
					preBuffer += '\n';
				} else if (appendToCell(' ')) {
					// A line break inside a table cell is just separation.
				} else if (!atLineStart) {
					// A backslash hard break survives trailing-space trimming.
					chunks.push('\\');
					line();
				}
				break;
			}

			case 'hr': {
				blank();
				write('---');
				blank();
				break;
			}

			case 'h1':
			case 'h2':
			case 'h3':
			case 'h4':
			case 'h5':
			case 'h6': {
				blank();
				if (!closing) {
					write(`${'#'.repeat(Number(tag[1]))} `);
				}
				if (closing) {
					blank();
				}
				break;
			}

			case 'ul':
			case 'ol': {
				if (!closing) {
					if (lists.length === 0) blank();
					else line();
					lists.push({ ordered: tag === 'ol', index: 0 });
				} else {
					lists.pop();
					if (lists.length === 0) blank();
					else line();
				}
				break;
			}

			case 'li': {
				if (!closing) {
					line();
					const frame = lists[lists.length - 1];
					if (frame != null) {
						frame.index += 1;
					}
					const indent = '  '.repeat(Math.max(0, lists.length - 1));
					const marker = frame?.ordered === true ? `${frame.index}. ` : '- ';
					write(`${indent}${marker}`);
				} else {
					line();
				}
				break;
			}

			case 'blockquote': {
				if (!closing) {
					blank();
					quoteDepth += 1;
				} else {
					quoteDepth = Math.max(0, quoteDepth - 1);
					blank();
				}
				break;
			}

			case 'table': {
				if (closing) {
					flushTable();
				} else {
					blank();
					table = { rows: [], row: null, cell: null };
				}
				break;
			}

			case 'tr': {
				if (closing) {
					if (table?.row != null) {
						table.rows.push(table.row);
						table.row = null;
					}
				} else if (table != null) {
					table.row = [];
				}
				break;
			}

			case 'td':
			case 'th': {
				if (closing) {
					if (table?.row != null && table.cell != null) {
						table.row.push(table.cell);
						table.cell = null;
					}
				} else if (table != null) {
					table.cell = '';
				}
				break;
			}

			case 'a': {
				if (closing) {
					const href = linkHrefs.pop();
					if (href != null) {
						write(`](${href})`);
					}
				} else {
					const href = attributeOf(attrs, 'href');
					if (href != null && href !== '' && !href.startsWith('#')) {
						linkHrefs.push(decodeEntities(href));
						write('[');
					}
				}
				break;
			}

			case 'strong':
			case 'b': {
				if (closing) endInline('**');
				else startInline('**');
				break;
			}

			case 'em':
			case 'i': {
				if (closing) endInline('*');
				else startInline('*');
				break;
			}

			case 'del':
			case 's':
			case 'strike': {
				if (closing) endInline('~~');
				else startInline('~~');
				break;
			}

			case 'img': {
				if (!closing && !inPre) {
					writeImage(attrs);
				}
				break;
			}

			default: {
				if (BLOCK_TAGS.has(tag)) {
					blank();
				}
				// Inline elements without a Markdown equivalent (span, sup, u,
				// ...) are dropped; their text still flows through.
				break;
			}
		}
	}

	// Close links left open by malformed markup, so brackets stay balanced.
	while (linkHrefs.length > 0) {
		emit(`](${linkHrefs.pop()})`);
	}
	if (timestampTags.length > 0) {
		line();
	}

	let markdown = normalize(chunks.join(''));
	if (markdown.trim() === '') {
		markdown = fallbackText(cleaned);
	} else if (hasTranscriptLines(markdown)) {
		// Only pay for the transcript pass when the document could contain one.
		markdown = mergeTranscriptLines(markdown);
	}
	return markdown;
}

function attributeOf(attrs: string, name: string): string | null {
	const pattern = new RegExp(
		`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
		'i',
	);
	const match = pattern.exec(attrs);
	if (match == null) return null;
	return match[1] ?? match[2] ?? match[3] ?? null;
}

function normalize(text: string): string {
	const lines = text.split('\n');
	const out: string[] = [];
	let inFence = false;

	for (const rawLine of lines) {
		const line = rawLine.replace(/[ \t]+$/, '');
		if (line.trimStart().startsWith('```')) {
			inFence = !inFence;
			out.push(line);
			continue;
		}
		if (inFence) {
			out.push(line);
			continue;
		}
		// Lines that are only blockquote markers carry no content.
		out.push(/^\s*(>\s*)+$/.test(line) ? '' : line);
	}

	return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Last-resort text extraction when the Markdown pass yields nothing. */
function fallbackText(html: string): string {
	return decodeEntities(stripNoise(html).replace(/<[^>]*>/g, ' '))
		.replace(/\s+/g, ' ')
		.trim();
}
