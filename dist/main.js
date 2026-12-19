// src/index.ts
import {
  Connector,
  upsert
} from "@gety-ai/connector-sdk";

// src/html.ts
var BLOCK_TAGS = /* @__PURE__ */ new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul"
]);
var DROPPED_ELEMENTS = [
  "script",
  "style",
  "head",
  "noscript",
  "template",
  "svg",
  "iframe",
  "object",
  "embed",
  "canvas"
];
var ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  sbquo: "\u201A",
  laquo: "\xAB",
  raquo: "\xBB",
  bull: "\u2022",
  middot: "\xB7",
  dagger: "\u2020",
  copy: "\xA9",
  reg: "\xAE",
  trade: "\u2122",
  deg: "\xB0",
  times: "\xD7",
  divide: "\xF7",
  plusmn: "\xB1",
  frac12: "\xBD",
  frac14: "\xBC",
  frac34: "\xBE",
  sup2: "\xB2",
  sup3: "\xB3",
  le: "\u2264",
  ge: "\u2265",
  ne: "\u2260",
  minus: "\u2212",
  prime: "\u2032",
  euro: "\u20AC",
  pound: "\xA3",
  yen: "\xA5",
  cent: "\xA2",
  sect: "\xA7",
  para: "\xB6",
  aacute: "\xE1",
  agrave: "\xE0",
  acirc: "\xE2",
  auml: "\xE4",
  aring: "\xE5",
  atilde: "\xE3",
  ccedil: "\xE7",
  eacute: "\xE9",
  egrave: "\xE8",
  ecirc: "\xEA",
  euml: "\xEB",
  iacute: "\xED",
  igrave: "\xEC",
  icirc: "\xEE",
  iuml: "\xEF",
  ntilde: "\xF1",
  oacute: "\xF3",
  ograve: "\xF2",
  ocirc: "\xF4",
  ouml: "\xF6",
  otilde: "\xF5",
  oslash: "\xF8",
  uacute: "\xFA",
  ugrave: "\xF9",
  ucirc: "\xFB",
  uuml: "\xFC",
  yacute: "\xFD",
  szlig: "\xDF",
  AElig: "\xC6",
  aelig: "\xE6",
  Oslash: "\xD8"
};
function decodeEntities(value) {
  return value.replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g,
    (match, body) => {
      if (body.startsWith("#")) {
        const hex = body[1] === "x" || body[1] === "X";
        const digits = hex ? body.slice(2) : body.slice(1);
        const code = Number.parseInt(digits, hex ? 16 : 10);
        if (!Number.isFinite(code) || code <= 0 || code > 1114111) {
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
    }
  );
}
function stripNoise(html) {
  const names = DROPPED_ELEMENTS.join("|");
  const attributes = `(?:[^>"']|"[^"]*"|'[^']*')*`;
  const selfClosing = new RegExp(`<(?:${names})\\b${attributes}\\/>`, "gi");
  const paired = new RegExp(
    `<(${names})\\b${attributes}(?<!\\/)>[\\s\\S]*?<\\/\\1\\s*>`,
    "gi"
  );
  return html.replace(selfClosing, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(paired, " ");
}
var TOKEN_PATTERN = /<(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g;
var TAG_PATTERN = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*?)\/?>$/;
function formatTimestamp(raw) {
  const value = raw.trim();
  if (value === "") return null;
  if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(value)) return value;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const rest = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(rest).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}
var TRANSCRIPT_CADENCE_SECONDS = 30;
function timestampSeconds(raw) {
  const value = raw.trim();
  if (value === "") return null;
  const parts = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (parts != null) {
    const first = Number(parts[1]);
    const second = Number(parts[2]);
    const third = parts[3] == null ? null : Number(parts[3]);
    return third == null ? first * 60 + second : first * 3600 + second * 60 + third;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}
function mergeTranscriptLines(markdown, cadenceSeconds = TRANSCRIPT_CADENCE_SECONDS) {
  const lines = markdown.split("\n");
  const out = [];
  let pendingBlank = 0;
  let anchor = null;
  const stampOf = (line) => {
    const match = /^\[(\d{1,3}:\d{2}(?::\d{2})?)\]\s*(.*)$/.exec(line);
    if (match == null) return null;
    const seconds = timestampSeconds(match[1]);
    return seconds == null ? null : { seconds, rest: match[2] };
  };
  for (const line of lines) {
    if (line.trim() === "") {
      pendingBlank += 1;
      continue;
    }
    const stamp = stampOf(line);
    const joins = stamp != null && anchor != null && stamp.seconds - anchor <= cadenceSeconds;
    if (joins && stamp != null) {
      const last = out.length - 1;
      const text = stamp.rest.trim();
      if (text !== "") {
        out[last] = out[last].endsWith(" ") || text === "" ? `${out[last]}${text}` : `${out[last]} ${text}`;
      }
      pendingBlank = 0;
      continue;
    }
    if (pendingBlank > 0 && out.length > 0) {
      out.push("");
      pendingBlank = 0;
    }
    out.push(line);
    anchor = stamp?.seconds ?? null;
  }
  return out.join("\n");
}
function trimHtmlAtTagBoundary(html, maxChars) {
  if (html.length <= maxChars) {
    return html;
  }
  const lastOpen = html.lastIndexOf("<", maxChars - 1);
  const lastClose = html.lastIndexOf(">", maxChars - 1);
  if (lastOpen > lastClose) {
    return lastClose > 0 ? html.slice(0, lastClose + 1) : html.slice(0, maxChars);
  }
  return html.slice(0, maxChars);
}
function hasTranscriptLines(markdown) {
  return /^\[\d{1,3}:\d{2}(?::\d{2})?\]/m.test(markdown);
}
function htmlToMarkdown(html, maxHtmlChars) {
  if (typeof html !== "string" || html.trim() === "") {
    return "";
  }
  const chunks = [];
  let atLineStart = true;
  let quoteDepth = 0;
  const lists = [];
  let table = null;
  let inPre = false;
  let preBuffer = "";
  let preLanguage = "";
  const linkHrefs = [];
  let pendingMarker = null;
  const timestampTags = [];
  const appendToCell = (text) => {
    if (table == null || table.cell == null) {
      return false;
    }
    table.cell += text;
    return true;
  };
  const emit = (text) => {
    if (text === "") return;
    if (appendToCell(text)) return;
    if (atLineStart) {
      chunks.push("> ".repeat(quoteDepth));
      atLineStart = false;
    }
    chunks.push(text);
  };
  const endsWithSpace = () => {
    if (table != null && table.cell != null) {
      return /[ \t]$/.test(table.cell);
    }
    const last = chunks[chunks.length - 1];
    return last != null && /[ \t]$/.test(last);
  };
  const write = (text) => {
    if (text === "") return;
    if (inPre) {
      emit(text);
      return;
    }
    if (pendingMarker != null) {
      let leading = /^[ \t]*/.exec(text)?.[0] ?? "";
      const rest = text.slice(leading.length);
      if (rest === "") {
        emit(leading);
        return;
      }
      if (leading !== "" && endsWithSpace()) {
        leading = "";
      }
      const marker = pendingMarker;
      pendingMarker = null;
      emit(leading);
      emit(marker);
      emit(rest);
      return;
    }
    if (text.startsWith(" ") && endsWithSpace()) {
      emit(text.replace(/^ +/, ""));
      return;
    }
    emit(text);
  };
  const writeImage = (attrs) => {
    const width = attributeOf(attrs, "width");
    const height = attributeOf(attrs, "height");
    if (width === "1" && height === "1") {
      return;
    }
    const alt = cleanAlt(
      attributeOf(attrs, "alt") ?? attributeOf(attrs, "title")
    );
    const src = attributeOf(attrs, "src") ?? attributeOf(attrs, "data-src");
    if (src == null || src.trim() === "") {
      if (alt != null) {
        write(`*[${alt}]*`);
      }
      return;
    }
    const target = src.trim().replace(/\s+/g, "%20");
    write(alt == null ? `![](${target})` : `![${alt}](${target})`);
  };
  const cleanAlt = (value) => {
    if (value == null) return null;
    const text = value.replace(/\s+/g, " ").replace(/[\[\]]/g, "").trim();
    return text === "" ? null : text;
  };
  const startInline = (marker) => {
    if (appendToCell(marker)) {
      return;
    }
    if (pendingMarker != null) {
      emit(pendingMarker);
    }
    pendingMarker = marker;
  };
  const trimTrailingSpaces = () => {
    if (table != null && table.cell != null) {
      const match2 = /[ \t]+$/.exec(table.cell);
      if (match2 == null) return "";
      table.cell = table.cell.slice(0, table.cell.length - match2[0].length);
      return match2[0];
    }
    const last = chunks.length - 1;
    if (last < 0) return "";
    const match = /[ \t]+$/.exec(chunks[last]);
    if (match == null) return "";
    chunks[last] = chunks[last].slice(0, chunks[last].length - match[0].length);
    if (chunks[last] === "") {
      chunks.pop();
    }
    return match[0];
  };
  const endInline = (marker) => {
    if (appendToCell(marker)) {
      return;
    }
    if (pendingMarker != null) {
      if (pendingMarker === marker) {
        pendingMarker = null;
        return;
      }
      emit(pendingMarker);
      pendingMarker = null;
    }
    const spaces = trimTrailingSpaces();
    emit(marker);
    if (spaces !== "") {
      emit(spaces);
    }
  };
  const trailingNewlines = () => {
    let count = 0;
    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      const chunk = chunks[index];
      let position = chunk.length - 1;
      while (position >= 0 && chunk[position] === "\n") {
        count += 1;
        position -= 1;
      }
      if (position >= 0) break;
    }
    return count;
  };
  const line = () => {
    if (appendToCell(" ")) return;
    if (trailingNewlines() < 1) {
      chunks.push("\n");
    }
    atLineStart = true;
  };
  const blank = () => {
    if (appendToCell(" ")) return;
    const have = trailingNewlines();
    if (have < 2) {
      chunks.push("\n".repeat(2 - have));
    }
    atLineStart = true;
  };
  const flushTable = () => {
    const current = table;
    table = null;
    if (current == null) return;
    if (current.row != null) {
      current.rows.push(current.row);
      current.row = null;
    }
    const rows = current.rows.map((row) => row.map((cell) => cell.replace(/\s+/g, " ").trim())).filter((row) => row.some((cell) => cell !== ""));
    if (rows.length === 0) return;
    const width = Math.max(...rows.map((row) => row.length));
    const normalized = rows.map(
      (row) => Array.from(
        { length: width },
        (_, index) => (row[index] ?? "").replace(/\|/g, "\\|")
      )
    );
    const [header, ...body] = normalized;
    blank();
    chunks.push(`| ${header.join(" | ")} |
`);
    chunks.push(`| ${header.map(() => "---").join(" | ")} |
`);
    for (const row of body) {
      chunks.push(`| ${row.join(" | ")} |
`);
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
    if (token.startsWith("<!--")) {
      continue;
    }
    if (!token.startsWith("<")) {
      const text = decodeEntities(token);
      if (inPre) {
        preBuffer += text;
      } else {
        write(text.replace(/\s+/g, " "));
      }
      continue;
    }
    const match = TAG_PATTERN.exec(token);
    if (match == null) {
      continue;
    }
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    const attrs = match[3] ?? "";
    if (!inPre && timestampTags.length === 0 && closing) {
    } else if (!inPre && closing && timestampTags.at(-1) === tag) {
      timestampTags.pop();
      if (timestampTags.length === 0) {
        line();
      }
    } else if (!inPre && !closing) {
      const stamp = formatTimestamp(attributeOf(attrs, "data-timestamp") ?? "");
      if (stamp != null) {
        if (timestampTags.length === 0) {
          line();
        }
        write(`[${stamp}] `);
        timestampTags.push(tag);
      }
    }
    switch (tag) {
      case "pre": {
        if (closing) {
          inPre = false;
          const code = preBuffer.replace(/^\n+|\n+$/g, "");
          if (code.trim() !== "") {
            blank();
            chunks.push(`\`\`\`${preLanguage}
${code}
\`\`\``);
            atLineStart = false;
            blank();
          }
          preBuffer = "";
          preLanguage = "";
        } else {
          blank();
          inPre = true;
          preBuffer = "";
        }
        break;
      }
      case "code": {
        if (inPre) {
          if (!closing) {
            const language = /(?:^|[\s"'])language-([A-Za-z0-9_+#-]+)/.exec(
              attrs
            );
            if (language != null) {
              preLanguage = language[1];
            }
          }
        } else {
          write("`");
        }
        break;
      }
      case "br": {
        if (inPre) {
          preBuffer += "\n";
        } else if (appendToCell(" ")) {
        } else if (!atLineStart) {
          chunks.push("\\");
          line();
        }
        break;
      }
      case "hr": {
        blank();
        write("---");
        blank();
        break;
      }
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        blank();
        if (!closing) {
          write(`${"#".repeat(Number(tag[1]))} `);
        }
        if (closing) {
          blank();
        }
        break;
      }
      case "ul":
      case "ol": {
        if (!closing) {
          if (lists.length === 0) blank();
          else line();
          lists.push({ ordered: tag === "ol", index: 0 });
        } else {
          lists.pop();
          if (lists.length === 0) blank();
          else line();
        }
        break;
      }
      case "li": {
        if (!closing) {
          line();
          const frame = lists[lists.length - 1];
          if (frame != null) {
            frame.index += 1;
          }
          const indent = "  ".repeat(Math.max(0, lists.length - 1));
          const marker = frame?.ordered === true ? `${frame.index}. ` : "- ";
          write(`${indent}${marker}`);
        } else {
          line();
        }
        break;
      }
      case "blockquote": {
        if (!closing) {
          blank();
          quoteDepth += 1;
        } else {
          quoteDepth = Math.max(0, quoteDepth - 1);
          blank();
        }
        break;
      }
      case "table": {
        if (closing) {
          flushTable();
        } else {
          blank();
          table = { rows: [], row: null, cell: null };
        }
        break;
      }
      case "tr": {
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
      case "td":
      case "th": {
        if (closing) {
          if (table?.row != null && table.cell != null) {
            table.row.push(table.cell);
            table.cell = null;
          }
        } else if (table != null) {
          table.cell = "";
        }
        break;
      }
      case "a": {
        if (closing) {
          const href = linkHrefs.pop();
          if (href != null) {
            write(`](${href})`);
          }
        } else {
          const href = attributeOf(attrs, "href");
          if (href != null && href !== "" && !href.startsWith("#")) {
            linkHrefs.push(decodeEntities(href));
            write("[");
          }
        }
        break;
      }
      case "strong":
      case "b": {
        if (closing) endInline("**");
        else startInline("**");
        break;
      }
      case "em":
      case "i": {
        if (closing) endInline("*");
        else startInline("*");
        break;
      }
      case "del":
      case "s":
      case "strike": {
        if (closing) endInline("~~");
        else startInline("~~");
        break;
      }
      case "img": {
        if (!closing && !inPre) {
          writeImage(attrs);
        }
        break;
      }
      default: {
        if (BLOCK_TAGS.has(tag)) {
          blank();
        }
        break;
      }
    }
  }
  while (linkHrefs.length > 0) {
    emit(`](${linkHrefs.pop()})`);
  }
  if (timestampTags.length > 0) {
    line();
  }
  let markdown = normalize(chunks.join(""));
  if (markdown.trim() === "") {
    markdown = fallbackText(cleaned);
  } else if (hasTranscriptLines(markdown)) {
    markdown = mergeTranscriptLines(markdown);
  }
  return markdown;
}
function attributeOf(attrs, name) {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    "i"
  );
  const match = pattern.exec(attrs);
  if (match == null) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}
function normalize(text) {
  const lines = text.split("\n");
  const out = [];
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/[ \t]+$/, "");
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    out.push(/^\s*(>\s*)+$/.test(line) ? "" : line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function fallbackText(html) {
  return decodeEntities(stripNoise(html).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

// src/readwise.ts
var API_BASE = "https://readwise.io/api/v3";
var V2_BASE = "https://readwise.io/api/v2";
var MAX_V2_PAGES = 100;
var ACCESS_TOKEN_URL = "https://readwise.io/access_token";
var READER_READ_URL = "https://read.readwise.io/read";
var DEFAULT_LIMIT = 100;
var DEFAULT_MIN_GAP_MS = 3200;
var API_TIMEOUT_MS = 3e4;
var MAX_ATTEMPTS = 5;
var MAX_LIST_PAGES = 1e3;
function newWalk(resumeCursor = null) {
  return { pages: 0, completed: false, reason: "incomplete", resumeCursor };
}
function createRateLimiter(minGapMs = DEFAULT_MIN_GAP_MS) {
  return { minGapMs, nextAllowedAt: 0 };
}
function requireToken(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Readwise Reader connector config field 'token' (Access Token) is required. Create one at ${ACCESS_TOKEN_URL}.`
    );
  }
  return value.trim();
}
async function* listPages(token, query, signal, limiter = createRateLimiter(0), walk = newWalk()) {
  const visited = /* @__PURE__ */ new Set();
  let pageCursor = walk.resumeCursor;
  for (; ; ) {
    const params = listParams(query);
    if (pageCursor != null) {
      params.set("pageCursor", pageCursor);
    }
    const page = await requestJson(
      `${API_BASE}/list/?${params.toString()}`,
      token,
      signal,
      limiter
    );
    walk.pages += 1;
    if (walk.pages % 25 === 0) {
      console.info(`readwise_reader: listed ${walk.pages} page(s) so far`);
    }
    yield page;
    const next = page.nextPageCursor;
    if (typeof next !== "string" || next === "") {
      walk.completed = true;
      walk.reason = "done";
      walk.resumeCursor = null;
      return;
    }
    if (visited.has(next)) {
      console.warn(
        `readwise_reader: Reader repeated page cursor "${next}"; stopping pagination to avoid an infinite loop`
      );
      walk.reason = "loop";
      walk.resumeCursor = null;
      return;
    }
    visited.add(next);
    if (walk.pages >= MAX_LIST_PAGES) {
      walk.reason = "page_limit";
      walk.resumeCursor = next;
      return;
    }
    pageCursor = next;
  }
}
async function fetchDocument(token, id, signal, limiter = createRateLimiter(0), options = {}) {
  const params = listParams({
    id,
    limit: 1,
    withHtmlContent: options.withHtmlContent
  });
  const page = await requestJson(
    `${API_BASE}/list/?${params.toString()}`,
    token,
    signal,
    limiter
  );
  return page.results?.[0] ?? null;
}
function listParams(query) {
  const params = new URLSearchParams();
  if (query.id != null && query.id !== "") {
    params.set("id", query.id);
  }
  if (query.updatedAfter != null && query.updatedAfter !== "") {
    params.set("updatedAfter", query.updatedAfter);
  }
  if (query.location != null && query.location !== "") {
    params.set("location", query.location);
  }
  if (query.category != null && query.category !== "") {
    params.set("category", query.category);
  }
  for (const tag of query.tag ?? []) {
    params.append("tag", tag);
  }
  if (query.withHtmlContent === true) {
    params.set("withHtmlContent", "true");
  }
  if (query.withRawSourceUrl === true) {
    params.set("withRawSourceUrl", "true");
  }
  params.set("limit", String(query.limit ?? DEFAULT_LIMIT));
  return params;
}
async function requestJson(url, token, signal, limiter, label = "/list/") {
  const response = await request(
    url,
    {
      method: "GET",
      headers: {
        Authorization: `Token ${token}`,
        Accept: "application/json"
      }
    },
    signal,
    limiter
  );
  if (!response.ok) {
    throw await describeError(label, response);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(
      `Readwise ${label} returned a body that is not JSON: ${messageOf(error)}`,
      { cause: error }
    );
  }
}
var OfflineError = class extends Error {
  constructor(cause) {
    super(
      "Readwise is unreachable: no network connection",
      { cause }
    );
    this.name = "OfflineError";
  }
};
var OFFLINE_CODES = /* @__PURE__ */ new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ECONNREFUSED"
]);
var OFFLINE_MESSAGE = new RegExp(
  "(?:dns error|failed to lookup address|network is unreachable|no route to host|host is unreachable|connection refused)",
  "i"
);
function isOfflineError(error) {
  if (error instanceof OfflineError) {
    return true;
  }
  if (error == null || typeof error !== "object") {
    return false;
  }
  const record = error;
  if (record.name === "OfflineError") {
    return true;
  }
  if (typeof record.code === "string" && OFFLINE_CODES.has(record.code)) {
    return true;
  }
  if ((error instanceof TypeError || record.name === "TypeError") && typeof record.message === "string" && OFFLINE_MESSAGE.test(record.message)) {
    return true;
  }
  if (record.cause != null && isOfflineError(record.cause)) {
    return true;
  }
  return false;
}
async function request(url, init, signal, limiter, timeoutMs = API_TIMEOUT_MS, maxAttempts = MAX_ATTEMPTS) {
  for (let attempt = 1; ; attempt += 1) {
    await throttle(limiter, signal);
    let response;
    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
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
          `Readwise request failed after ${attempt} attempts: ${messageOf(error)}`,
          { cause: error }
        );
      }
      console.warn(
        `readwise_reader: attempt ${attempt} failed (${messageOf(error)}); retrying`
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
    await response.body?.cancel().catch(() => {
    });
    await sleep(retryDelayMs(response, attempt), signal);
  }
}
async function throttle(limiter, signal) {
  const wait = limiter.nextAllowedAt - Date.now();
  if (wait > 0) {
    await sleep(wait, signal);
  }
  limiter.nextAllowedAt = Date.now() + limiter.minGapMs;
}
var MAX_RETRY_DELAY_MS = 6e4;
function backoffMs(attempt) {
  return Math.min(500 * 2 ** attempt, 8e3);
}
function retryDelayMs(response, attempt, now = Date.now()) {
  const raw = response.headers.get("retry-after")?.trim();
  if (raw != null && raw !== "") {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1e3, MAX_RETRY_DELAY_MS);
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
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Readwise request aborted."));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Readwise request aborted."));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function messageOf(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}
async function describeError(route, response) {
  const text = await response.text().catch(() => "");
  const detail = extractDetail(text);
  const message = `Readwise ${route} failed with HTTP ${response.status}${detail === "" ? "" : `: ${detail}`}`;
  if (response.status === 401 || response.status === 403) {
    return new Error(
      `${message}
Readwise rejected the token. Copy a fresh value from ${ACCESS_TOKEN_URL} into the connector's 'token' (Access Token) field. Reader tokens are long-lived, but they are invalidated when the account password or Readwise session changes.`
    );
  }
  if (response.status === 429) {
    return new Error(
      `${message}
Readwise rate-limits the Reader API to 20 requests per minute per token. The connector already throttles and retries, so seeing this usually means another client is using the same token or the sync frequency is too high.`
    );
  }
  return new Error(message);
}
function extractDetail(text) {
  const trimmed = text.trim();
  if (trimmed === "") {
    return "";
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed != null && typeof parsed === "object") {
      const record = parsed;
      for (const key of ["detail", "message", "error"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim() !== "") {
          return value.trim().slice(0, 300);
        }
      }
    }
  } catch {
  }
  return trimmed.slice(0, 300);
}
function listV2Highlights(token, signal, limiter = createRateLimiter(0)) {
  return collectV2(
    `${V2_BASE}/highlights/?page_size=1000`,
    token,
    signal,
    limiter
  );
}
async function listV2Books(token, signal, limiter = createRateLimiter(0)) {
  const pull = await collectV2(
    `${V2_BASE}/books/?page_size=1000`,
    token,
    signal,
    limiter
  );
  const books = /* @__PURE__ */ new Map();
  for (const book of pull.items) {
    if (typeof book.id === "number") {
      books.set(book.id, book);
    }
  }
  return books;
}
async function collectV2(first, token, signal, limiter) {
  const items = [];
  let url = first;
  let pages = 0;
  while (url != null) {
    const page = await requestJson(
      url,
      token,
      signal,
      limiter,
      "/api/v2/"
    );
    pages += 1;
    if (pages % 25 === 0) {
      console.info(`readwise_reader: read ${pages} page(s) from ${first}`);
    }
    items.push(...page.results ?? []);
    const next = page.next;
    url = typeof next === "string" && next !== "" ? next : null;
    if (url != null && pages >= MAX_V2_PAGES) {
      console.warn(
        `readwise_reader: stopped reading ${first} after ${pages} page(s); the rest is left for the next poll`
      );
      return { items, complete: false };
    }
  }
  return { items, complete: true };
}

// src/docs.ts
var DOC_TYPES = {
  document: "readwise_reader:document",
  highlight: "readwise_reader:highlight",
  note: "readwise_reader:note"
};
var FEED_LOCATION = "feed";
var MAX_DOC_BYTES = 8 * 1024 * 1024;
var DEFAULT_MAX_CONTENT_KB = 512;
var MIN_CONTENT_KB = 32;
var MAX_CONTENT_KB = 8 * 1024;
var ULID_SOURCE = "[0-9A-HJKMNP-TV-Z]{26}";
var TITLE_LIMIT = 80;
var LOOKS_LIKE_HTML = /<\/?[a-zA-Z][^>]*>/;
var encoder = new TextEncoder();
function idOf(doc) {
  if (typeof doc.id !== "string") {
    return null;
  }
  const id = doc.id.trim();
  return id === "" ? null : id;
}
function documentKind(doc) {
  const category = typeof doc.category === "string" ? doc.category.trim().toLowerCase() : "";
  if (category === "note") {
    return "note";
  }
  if (category === "highlight") {
    return "highlight";
  }
  if (typeof doc.parent_id === "string" && doc.parent_id.trim() !== "") {
    return "highlight";
  }
  return "document";
}
function isInScope(doc, filter) {
  if (!filter.includeFeed && doc.location === FEED_LOCATION) {
    return false;
  }
  if (!filter.includeHighlights && documentKind(doc) !== "document") {
    return false;
  }
  return true;
}
function docTypeFor(kind) {
  return DOC_TYPES[kind];
}
function readerUrl(id) {
  return `${READER_READ_URL}/${encodeURIComponent(id)}`;
}
function tagList(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "");
  }
  if (value != null && typeof value === "object") {
    return Object.keys(value).map((key) => key.trim()).filter((key) => key !== "");
  }
  return [];
}
function rfc3339(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "" || Number.isNaN(Date.parse(trimmed))) {
    return null;
  }
  return trimmed;
}
function buildDoc(doc, options, parent) {
  const id = idOf(doc);
  if (id == null) {
    return null;
  }
  const kind = documentKind(doc);
  const metadata = {
    url: readerUrl(id),
    kind
  };
  const strings = [
    ["created_at", rfc3339(doc.created_at)],
    ["author", doc.author],
    ["site_name", doc.site_name],
    ["category", doc.category],
    ["location", doc.location],
    ["source", doc.source],
    ["source_url", doc.source_url],
    ["published_date", doc.published_date],
    ["reading_time", doc.reading_time],
    // Indexed through `schema.extra_gety_indexed_fields` so a personal note
    // stays searchable even when the document's own text overshadows it.
    ["note", doc.notes]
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
    metadata.tags = tags.join(", ");
  }
  if (typeof doc.word_count === "number" && Number.isFinite(doc.word_count)) {
    metadata.word_count = doc.word_count;
  }
  if (typeof doc.reading_progress === "number" && Number.isFinite(doc.reading_progress)) {
    metadata.reading_progress = doc.reading_progress;
  }
  const parentName = nonEmptyString(parent?.title);
  if (parentName != null && kind !== "document") {
    metadata.parent_title = parentName;
  }
  const parentAuthor = nonEmptyString(parent?.author);
  if (parentAuthor != null && kind !== "document") {
    metadata.parent_author = parentAuthor;
  }
  const highlightLocation = formatHighlightLocation(doc.highlight_location);
  if (highlightLocation != null) {
    metadata.highlight_location = highlightLocation;
  }
  if (typeof doc.highlight_offset === "number" && Number.isFinite(doc.highlight_offset)) {
    metadata.highlight_offset = doc.highlight_offset;
  }
  const wire = {
    id,
    title: titleFor(doc, kind),
    doc_type: docTypeFor(kind),
    metadata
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
function buildContent(doc, options, parent) {
  const limit = options.maxContentBytes ?? MAX_DOC_BYTES;
  const maxHtmlChars = limit < MAX_DOC_BYTES ? Math.max(limit * 8, 2 * 1024 * 1024) : void 0;
  const kind = documentKind(doc);
  let body = null;
  if (options.fetchFullContent) {
    const html = nonEmptyString(doc.html_content);
    if (html != null) {
      const markdown2 = htmlToMarkdown(html, maxHtmlChars);
      if (markdown2.trim() !== "") {
        body = { text: markdown2, format: "markdown" };
      }
    }
  }
  if (body == null) {
    const raw = nonEmptyString(doc.content) ?? nonEmptyString(doc.text);
    if (raw != null) {
      const looksLikeHtml = LOOKS_LIKE_HTML.test(raw);
      const text = looksLikeHtml ? htmlToMarkdown(raw, maxHtmlChars) : raw;
      if (text.trim() !== "") {
        body = { text, format: looksLikeHtml ? "markdown" : "plaintext" };
      }
    }
  }
  if (kind === "document") {
    return capContent(pinnedDocument(doc, body), limit);
  }
  const byline = childByline(doc, parent);
  const note = nonEmptyString(doc.notes);
  const parts = [];
  if (body != null) {
    parts.push(body.text);
  }
  if (byline != null) {
    parts.push(byline);
  }
  if (note != null && !(body?.text ?? "").includes(note)) {
    parts.push(note);
  }
  if (parts.length === 0) {
    return null;
  }
  const markdown = body?.format === "markdown" || byline != null;
  return capContent({
    text: parts.join("\n\n"),
    format: markdown ? "markdown" : "plaintext"
  }, limit);
}
function pinnedDocument(doc, body) {
  const blocks = [];
  const summary = nonEmptyString(doc.summary);
  if (summary != null) {
    blocks.push(`> **AI summary**
>
${quote(summary)}`);
  }
  const note = nonEmptyString(doc.notes);
  if (note != null) {
    blocks.push(`> **My note**
>
${quote(note)}`);
  }
  if (blocks.length === 0) {
    return body;
  }
  const head = blocks.join("\n\n");
  if (body == null) {
    return { text: head, format: "markdown" };
  }
  return { text: `${head}

---

${body.text}`, format: "markdown" };
}
function quote(text) {
  return text.split(/\r?\n/).map(
    (line) => line.trim() === "" ? ">" : `> ${line}`
  ).join("\n");
}
function childByline(doc, parent) {
  const title = nonEmptyString(parent?.title);
  const author = nonEmptyString(parent?.author) ?? nonEmptyString(doc.author);
  if (author != null && title != null) {
    return `\u2014 **${author}**, *${title}*`;
  }
  if (title != null) {
    return `\u2014 *${title}*`;
  }
  if (author != null) {
    return `\u2014 **${author}**`;
  }
  return null;
}
function deriveReadStatus(doc) {
  const progress = typeof doc.reading_progress === "number" && Number.isFinite(doc.reading_progress) ? doc.reading_progress : null;
  if (doc.location === "archive") {
    return "read";
  }
  if (progress == null) {
    return null;
  }
  if (progress >= 1) {
    return "read";
  }
  return progress > 0 ? "reading" : "unread";
}
function passageText(doc) {
  const raw = nonEmptyString(doc.content) ?? nonEmptyString(doc.text);
  if (raw == null) {
    return null;
  }
  const text = LOOKS_LIKE_HTML.test(raw) ? htmlToMarkdown(raw) : raw;
  return text.trim() === "" ? null : text;
}
function titleFor(doc, kind) {
  const explicit = nonEmptyString(doc.title);
  if (explicit != null) {
    return explicit;
  }
  if (kind !== "document") {
    const text = passageText(doc) ?? nonEmptyString(doc.notes) ?? nonEmptyString(doc.summary);
    if (text != null) {
      return truncateTitle(text);
    }
    return kind === "note" ? "Reader note" : "Reader highlight";
  }
  return firstNonEmpty(doc.source_url, doc.url, "Untitled");
}
function truncateTitle(text, limit = TITLE_LIMIT) {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= limit) {
    return flat;
  }
  return `${flat.slice(0, limit - 1).trimEnd()}\u2026`;
}
function formatHighlightLocation(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (Array.isArray(value)) {
    const parts = value.filter(
      (part) => typeof part === "string" && part.trim() !== ""
    );
    return parts.length === 0 ? null : parts.join(",");
  }
  return null;
}
function capContent(content, limit = MAX_DOC_BYTES) {
  if (content == null) {
    return null;
  }
  const label = limit >= 1024 * 1024 && limit % (1024 * 1024) === 0 ? `${limit / (1024 * 1024)} MB` : `${Math.round(limit / 1024)} KB`;
  const note = `

[readwise_reader: document truncated at ${label}]`;
  let text = content.text;
  if (text.length > limit) {
    text = text.slice(0, limit);
  } else if (encoder.encode(text).length <= limit) {
    return content;
  }
  let cut = text.length;
  while (cut > 0 && encoder.encode(text.slice(0, cut)).length > limit) {
    cut = Math.max(0, cut - 1024);
  }
  if (cut === 0) {
    return content;
  }
  return {
    ...content,
    text: `${text.slice(0, cut).trimEnd()}${note}`
  };
}
function firstNonEmpty(...values) {
  for (const value of values) {
    const text = nonEmptyString(value);
    if (text != null) {
      return text;
    }
  }
  return "Untitled";
}
function nonEmptyString(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}
var BOOK_HIGHLIGHT_TYPE = "readwise_reader:book_highlight";
function ulidIn(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = new RegExp(
    `(?<![0-9A-Za-z])${ULID_SOURCE}(?![0-9A-Za-z])`,
    "i"
  ).exec(value);
  return match?.[0] ?? null;
}
function bookHighlightId(id) {
  const hex = Math.trunc(Math.abs(id)).toString(16).toUpperCase().padStart(
    23,
    "0"
  );
  return `RW2${hex}`;
}
function buildBookHighlight(highlight, book) {
  const number = typeof highlight.id === "number" && Number.isFinite(highlight.id) ? highlight.id : null;
  const passage = nonEmptyString(highlight.text);
  if (number == null || passage == null) {
    return null;
  }
  const note = nonEmptyString(highlight.note);
  const bookTitle = nonEmptyString(book?.title);
  const metadata = {
    kind: "book_highlight",
    readwise_id: String(number)
  };
  const strings = [
    ["url", highlight.url],
    ["parent_title", bookTitle],
    ["author", book?.author],
    ["category", book?.category],
    ["source", book?.source],
    ["created_at", rfc3339(highlight.highlighted_at)],
    ["note", note]
  ];
  for (const [key, value] of strings) {
    const text2 = nonEmptyString(value);
    if (text2 != null) {
      metadata[key] = text2;
    }
  }
  const tags = tagList(
    (highlight.tags ?? []).map((tag) => tag?.name ?? "").filter(
      (name) => name !== ""
    )
  );
  if (tags.length > 0) {
    metadata.tags = tags.join(", ");
  }
  if (typeof highlight.location === "number" && Number.isFinite(highlight.location)) {
    metadata.highlight_location = highlight.location;
  }
  const parts = [passage];
  if (bookTitle != null || book?.author != null) {
    parts.push(
      childByline({}, {
        title: bookTitle,
        author: book?.author ?? null
      }) ?? ""
    );
  }
  if (note != null && !passage.includes(note)) {
    parts.push(note);
  }
  const text = parts.filter((part) => part !== "").join("\n\n");
  const wire = {
    id: bookHighlightId(number),
    title: truncateTitle(passage, TITLE_LIMIT) ?? bookTitle ?? "Book highlight",
    doc_type: BOOK_HIGHLIGHT_TYPE,
    metadata,
    content: text,
    content_format: "plaintext",
    original_file_size: encoder.encode(text).length
  };
  const updatedAt = rfc3339(highlight.updated) ?? rfc3339(highlight.highlighted_at);
  if (updatedAt != null) {
    wire.doc_updated_at = updatedAt;
  }
  return wire;
}

// src/config.ts
var DEFAULT_RECONCILE_POLLS = 288;
var ULID_EXTRACTOR = new RegExp(
  `(?<![0-9A-Za-z])${ULID_SOURCE}(?![0-9A-Za-z])`,
  "gi"
);
var FORCE_RECONCILE = /\breconcile[\s_-]*force\b/i;
function readOptions(config) {
  const raw = config ?? {};
  return {
    token: requireToken(raw.token),
    includeHighlights: flag(raw.include_highlights, true),
    includeFeed: flag(raw.include_feed, false),
    fetchFullContent: flag(raw.fetch_full_content, true),
    reconcileDeletes: flag(raw.reconcile_deletes, true),
    reconcileIntervalPolls: positiveInteger(
      raw.reconcile_interval_polls,
      DEFAULT_RECONCILE_POLLS
    ),
    reindex: parseReindex(raw.reindex),
    includeV2Books: flag(raw.include_v2_book_highlights, false),
    maxContentBytes: contentBytes(raw.max_content_kb)
  };
}
function contentBytes(value, fallbackKb = DEFAULT_MAX_CONTENT_KB) {
  const kb = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(kb) || kb <= 0) {
    return Math.min(MAX_DOC_BYTES, fallbackKb * 1024);
  }
  const clamped = Math.min(Math.max(kb, MIN_CONTENT_KB), MAX_CONTENT_KB);
  return Math.round(clamped) * 1024;
}
function parseReindex(value) {
  if (typeof value !== "string") {
    return null;
  }
  const raw = value.trim();
  if (raw === "") {
    return null;
  }
  const force = FORCE_RECONCILE.test(raw);
  if (/^(all|\*)$/i.test(raw)) {
    return { raw, all: true, ids: [], force: true };
  }
  const ids = [
    ...new Set((raw.match(ULID_EXTRACTOR) ?? []).map((id) => id.toLowerCase()))
  ];
  return { raw, all: false, ids, force };
}
function scopeSignature(options) {
  return `highlights=${options.includeHighlights};feed=${options.includeFeed}`;
}
function contentSignature(options) {
  return `full=${options.fetchFullContent};max=${options.maxContentBytes ?? MAX_DOC_BYTES}`;
}
function flag(value, fallback) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true" || text === "1" || text === "yes") {
      return true;
    }
    if (text === "false" || text === "0" || text === "no") {
      return false;
    }
  }
  return fallback;
}
function positiveInteger(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.floor(parsed);
}

// src/plan.ts
import { del } from "@gety-ai/connector-sdk";
var DRIFT_MIN_KNOWN = 20;
var DRIFT_RATIO = 0.5;
var MAX_CONFIRMED_COLLAPSES = 3;
function deletesFor(ids) {
  return [...ids].map((id) => del(id));
}
function planReconcile(known, seen, previousCollapses = 0, minKnown = DRIFT_MIN_KNOWN, ratio = DRIFT_RATIO) {
  const knownIds = [...known];
  const seenIds = new Set(seen);
  const missing = knownIds.filter((id) => !seenIds.has(id));
  const looksTruncated = knownIds.length >= minKnown && seenIds.size < knownIds.length * ratio;
  const consecutiveCollapses = looksTruncated ? Math.max(0, Math.floor(previousCollapses)) + 1 : 0;
  return {
    missing,
    collapsed: looksTruncated && consecutiveCollapses < MAX_CONFIRMED_COLLAPSES,
    consecutiveCollapses,
    missingCount: missing.length,
    knownCount: knownIds.length,
    seenCount: seenIds.size
  };
}

// src/state.ts
var STATE_VERSION = 2;
var CURSOR_OVERLAP_MS = 5 * 60 * 1e3;
function emptyState() {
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
    v2ids: []
  };
}
function normalizeState(raw) {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return emptyState();
  }
  const record = raw;
  const polls = Number(record.pollsSinceReconcile);
  const collapses = Number(record.collapses);
  const v2Collapses = Number(record.v2Collapses);
  return {
    version: finiteInteger(record.version) ?? STATE_VERSION,
    scope: typeof record.scope === "string" ? record.scope : null,
    content: typeof record.content === "string" ? record.content : null,
    extract: typeof record.extract === "string" ? record.extract : null,
    cursor: typeof record.cursor === "string" && record.cursor !== "" ? record.cursor : null,
    ids: stringList(record.ids),
    resumeCursor: typeof record.resumeCursor === "string" && record.resumeCursor !== "" ? record.resumeCursor : null,
    pollsSinceReconcile: Number.isFinite(polls) && polls >= 0 ? Math.floor(polls) : 0,
    collapses: Number.isFinite(collapses) && collapses >= 0 ? Math.floor(collapses) : 0,
    v2Collapses: Number.isFinite(v2Collapses) && v2Collapses >= 0 ? Math.floor(v2Collapses) : 0,
    lastReindex: typeof record.lastReindex === "string" && record.lastReindex ? record.lastReindex : null,
    titles: titleMap(record.titles),
    authors: titleMap(record.authors),
    v2ids: stringList(record.v2ids)
  };
}
function titleMap(value) {
  const result = {};
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return result;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" && entry !== "" && key !== "") {
      result[key] = entry.length > 200 ? entry.slice(0, 200) : entry;
    }
  }
  return result;
}
function overlapCursor(cursor, overlapMs = CURSOR_OVERLAP_MS) {
  const parsed = Date.parse(cursor);
  if (!Number.isFinite(parsed)) {
    return cursor;
  }
  return new Date(parsed - overlapMs).toISOString();
}
function stringList(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = /* @__PURE__ */ new Set();
  for (const entry of value) {
    if (typeof entry === "string" && entry !== "") {
      seen.add(entry);
    }
  }
  return [...seen];
}
function finiteInteger(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.floor(parsed) : void 0;
}

// src/index.ts
var EXTRACT_VERSION = 7;
var LOG = "readwise_reader:";
var ReadwiseReaderConnector = class extends Connector {
  /**
   * Gety calls this before the first poll. Config errors are thrown here so the
   * connector shows up as misconfigured instead of failing on every poll.
   */
  onLoad() {
    const options = readOptions(this.config);
    if (options.reindex != null && !options.reindex.all && options.reindex.ids.length === 0 && !options.reindex.force) {
      console.warn(
        `${LOG} the reindex setting contains no document ids, so it does nothing. Use "all" for a full rebuild, a Reader URL, or "reconcile-force" to apply a withheld deletion check.`
      );
    }
  }
  async *poll() {
    const options = readOptions(this.config);
    const previous = normalizeState(this.lastState);
    const limiter = createRateLimiter();
    const startedAt = Date.now();
    const scope = scopeSignature(options);
    const content = contentSignature(options);
    const extract = String(EXTRACT_VERSION);
    const known = new Set(previous.ids ?? []);
    const titles = new Map(
      Object.entries(previous.titles ?? {})
    );
    const authors = new Map(
      Object.entries(previous.authors ?? {})
    );
    const deferred = [];
    const MAX_PENDING_CHILDREN = 25e3;
    const state = { ...previous, scope, content, extract };
    const current = () => ({ ...state, ids: [...known] });
    const drainChildren = () => {
      if (deferred.length === 0) {
        return [];
      }
      const held = new Set(deferred.map((doc) => idOf(doc)).filter(Boolean));
      const ordered = [
        ...deferred.filter((doc) => !held.has(doc.parent_id ?? "")),
        ...deferred.filter((doc) => held.has(doc.parent_id ?? ""))
      ];
      const updates = [];
      for (const doc of ordered) {
        const parentId = doc.parent_id ?? null;
        const wire = this.build(
          doc,
          options,
          parentId != null ? {
            title: titles.get(parentId) ?? null,
            author: authors.get(parentId) ?? null
          } : null
        );
        if (wire == null) {
          continue;
        }
        updates.push(upsert(wire));
        upserts += 1;
        const childId = idOf(doc);
        if (childId != null) {
          titles.set(childId, wire.title);
        }
      }
      deferred.length = 0;
      return updates;
    };
    let upserts = 0;
    let removed = 0;
    let pages = 0;
    try {
      const scopeChanged = previous.scope != null && previous.scope !== scope;
      const contentChanged = previous.content != null && previous.content !== content;
      const extractChanged = previous.extract != null && previous.extract !== extract;
      const request2 = options.reindex;
      const pending = request2 != null && request2.raw !== previous.lastReindex;
      const rebuild = scopeChanged || contentChanged || extractChanged || pending && request2.all;
      if (pending) {
        state.lastReindex = request2.raw;
      } else if (request2 == null) {
        state.lastReindex = null;
      }
      this.announce(previous, { scope, content, extract }, {
        scopeChanged,
        contentChanged,
        extractChanged,
        rebuild
      });
      const forced = pending && request2 != null && request2.force;
      if (rebuild) {
        const stale = [...known, ...state.v2ids ?? []];
        known.clear();
        titles.clear();
        authors.clear();
        state.v2ids = [];
        state.cursor = null;
        state.resumeCursor = null;
        removed += stale.length;
        yield { updates: deletesFor(stale), state: current() };
      } else if (!options.includeV2Books && (state.v2ids?.length ?? 0) > 0) {
        const staleV2 = state.v2ids ?? [];
        state.v2ids = [];
        removed += staleV2.length;
        yield { updates: deletesFor(staleV2), state: current() };
      }
      const full = state.cursor == null;
      if (full) {
        console.log(
          `${LOG} full pass over the library (full text ${options.fetchFullContent ? "on" : "off"}, highlights ${options.includeHighlights ? "on" : "off"}, feed ${options.includeFeed ? "on" : "off"})`
        );
      }
      const query = {
        limit: DEFAULT_LIMIT,
        withHtmlContent: options.fetchFullContent
      };
      if (!full) {
        query.updatedAfter = overlapCursor(state.cursor);
      }
      const walk = newWalk(full ? state.resumeCursor ?? null : null);
      if (walk.resumeCursor != null) {
        console.log(
          `${LOG} resuming the interrupted pass from its saved page cursor`
        );
      }
      for await (const page of listPages(
        options.token,
        query,
        this.signal,
        limiter,
        walk
      )) {
        pages += 1;
        const updates = [];
        for (const doc of page.results ?? []) {
          const id = idOf(doc);
          if (id == null || !isInScope(doc, options)) {
            continue;
          }
          known.add(id);
          if (documentKind(doc) !== "document") {
            deferred.push(doc);
            continue;
          }
          const wire = this.build(doc, options, null);
          if (wire == null) {
            continue;
          }
          updates.push(upsert(wire));
          upserts += 1;
          titles.set(id, wire.title);
          const author = metadataString(wire.metadata, "author");
          if (author != null) {
            authors.set(id, author);
          }
        }
        if (deferred.length >= MAX_PENDING_CHILDREN) {
          updates.push(...drainChildren());
        }
        if (updates.length > 0) {
          yield { updates };
        }
      }
      for (const id of [...titles.keys()]) {
        if (!known.has(id)) {
          titles.delete(id);
        }
      }
      for (const id of [...authors.keys()]) {
        if (!known.has(id) || !titles.has(id)) {
          authors.delete(id);
        }
      }
      const children = drainChildren();
      state.titles = Object.fromEntries(titles);
      state.authors = Object.fromEntries(authors);
      if (children.length > 0) {
        yield { updates: children, state: current() };
      }
      if (!walk.completed) {
        state.resumeCursor = full ? walk.resumeCursor : null;
        if (pending) {
          state.lastReindex = previous.lastReindex;
        }
        console.warn(
          `${LOG} the pass stopped after ${walk.pages} page(s) (${walk.reason}); the watermark stays at ${state.cursor ?? "the start"} and the next poll ${state.resumeCursor != null ? "resumes from the saved page cursor" : "starts this pass over"}`
        );
        yield { updates: [], state: current() };
        return;
      }
      state.resumeCursor = null;
      if (pending && request2 != null && !request2.all) {
        for (const id of request2.ids) {
          const updates = await this.reindexOne(
            id,
            options,
            limiter,
            known,
            titles,
            authors
          );
          if (updates.length === 0) {
            continue;
          }
          state.titles = Object.fromEntries(titles);
          state.authors = Object.fromEntries(authors);
          upserts += 1;
          yield { updates, state: current() };
        }
      }
      if (options.includeV2Books) {
        const books = await listV2Books(
          options.token,
          this.signal,
          limiter
        );
        const pull = await listV2Highlights(
          options.token,
          this.signal,
          limiter
        );
        const before = new Set(state.v2ids ?? []);
        const seen = /* @__PURE__ */ new Set();
        const updates = [];
        for (const highlight of pull.items) {
          if (highlight.is_discard === true) {
            continue;
          }
          const readerId = ulidIn(highlight.url);
          if (readerId != null && known.has(readerId)) {
            continue;
          }
          const bookId = Number(highlight.book_id);
          const wire = buildBookHighlight(
            highlight,
            books.get(bookId) ?? null
          );
          if (wire == null) {
            continue;
          }
          seen.add(wire.id);
          updates.push(upsert(wire));
        }
        if (!pull.complete) {
          state.v2ids = [...seen];
        } else if (options.reconcileDeletes && before.size > 0) {
          const plan = planReconcile(
            before,
            seen,
            previous.v2Collapses ?? 0
          );
          state.v2ids = [...seen];
          state.v2Collapses = plan.consecutiveCollapses;
          if (plan.collapsed && !forced) {
            console.warn(
              `${LOG} book highlights: saw only ${plan.seenCount} of ${plan.knownCount}; withholding ${plan.missing.length} deletion(s) this time (attempt ${plan.consecutiveCollapses} of ${MAX_CONFIRMED_COLLAPSES}). Set the reindex field to "reconcile-force" to apply them now.`
            );
          } else {
            if (plan.collapsed) {
              console.warn(
                `${LOG} book highlights: applying ${plan.missing.length} deletion(s) with the drift guard overridden`
              );
            }
            updates.push(...deletesFor(plan.missing));
            state.v2Collapses = 0;
          }
        } else {
          state.v2ids = [...seen];
        }
        if (updates.length > 0) {
          yield { updates, state: current() };
        }
      }
      state.cursor = new Date(startedAt).toISOString();
      state.pollsSinceReconcile = (previous.pollsSinceReconcile ?? 0) + 1;
      if (options.reconcileDeletes) {
        const due = forced || state.pollsSinceReconcile >= options.reconcileIntervalPolls;
        if (due) {
          const seen = await this.enumerate(options, limiter);
          if (seen == null) {
            state.pollsSinceReconcile = 0;
            console.warn(
              `${LOG} full check did not finish; skipping deletion this time and trying again at the next scheduled check`
            );
          } else {
            const plan = planReconcile(
              known,
              seen,
              previous.collapses ?? 0
            );
            state.collapses = plan.consecutiveCollapses;
            if (plan.collapsed && !forced) {
              state.pollsSinceReconcile = 0;
              console.warn(
                `${LOG} full check saw only ${plan.seenCount} of ${plan.knownCount} documents; withholding ${plan.missingCount} deletion(s) this time (attempt ${plan.consecutiveCollapses} of ${MAX_CONFIRMED_COLLAPSES}). Set the reindex field to "reconcile-force" to apply them now.`
              );
            } else {
              if (plan.collapsed) {
                console.warn(
                  `${LOG} applying ${plan.missingCount} deletion(s) with the drift guard overridden`
                );
              }
              for (const id of plan.missing) {
                known.delete(id);
              }
              removed += plan.missing.length;
              state.pollsSinceReconcile = 0;
              state.collapses = 0;
              if (plan.missing.length > 0) {
                yield {
                  updates: deletesFor(plan.missing),
                  state: current()
                };
              }
            }
          }
        }
      }
      console.log(
        `${LOG} ${full ? "full" : "delta"} pass done: ${upserts} upsert(s), ${removed} delete(s), ${pages} page(s) in ${Date.now() - startedAt}ms`
      );
    } catch (error) {
      if (this.signal.aborted) {
        return;
      }
      if (isOfflineError(error)) {
        console.log(`${LOG} ${messageOf2(error)}; skipping this poll`);
        return;
      }
      throw error;
    }
    yield { updates: [], state: current() };
  }
  /**
   * Re-reads one document named by the `reindex` field.
   *
   * Reader can drop a document between the settings being written and the poll
   * running, and a single request can fail on its own; either way the rest of
   * the batch and the poll itself must survive it.
   */
  async reindexOne(id, options, limiter, known, titles, authors) {
    let doc;
    try {
      doc = await fetchDocument(
        options.token,
        id,
        this.signal,
        limiter,
        { withHtmlContent: options.fetchFullContent }
      );
    } catch (error) {
      if (this.signal.aborted) {
        throw error;
      }
      console.warn(
        `${LOG} could not re-read document ${id}: ${messageOf2(error)}; skipping it`
      );
      return [];
    }
    if (doc == null) {
      console.warn(`${LOG} Reader has no document ${id}; skipping`);
      return [];
    }
    if (!isInScope(doc, options)) {
      console.warn(
        `${LOG} document ${id} is outside the configured scope; skipping`
      );
      return [];
    }
    const parentId = doc.parent_id ?? null;
    const wire = this.build(
      doc,
      options,
      parentId != null ? {
        title: titles.get(parentId) ?? null,
        author: authors.get(parentId) ?? null
      } : null
    );
    if (wire == null) {
      return [];
    }
    known.add(id);
    titles.set(id, wire.title);
    const author = metadataString(wire.metadata, "author");
    if (author != null) {
      authors.set(id, author);
    } else {
      authors.delete(id);
    }
    return [upsert(wire)];
  }
  /**
   * Builds one Gety document, isolating failures.
   *
   * One malformed document (an unparseable date, a pathological HTML body)
   * should cost that document, not the whole poll.
   */
  build(doc, options, parent) {
    try {
      return buildDoc(doc, options, parent);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `${LOG} skipping document ${idOf(doc) ?? "(no id)"}: ${message}`
      );
      return null;
    }
  }
  /**
   * Walks the whole library without fetching content, to learn which ids the
   * API still has. Only ids in scope are collected: documents excluded by a
   * setting are not deletions.
   */
  async enumerate(options, limiter) {
    const seen = /* @__PURE__ */ new Set();
    const walk = newWalk();
    for await (const page of listPages(
      options.token,
      { limit: DEFAULT_LIMIT },
      this.signal,
      limiter,
      walk
    )) {
      for (const doc of page.results ?? []) {
        const id = idOf(doc);
        if (id != null && isInScope(doc, options)) {
          seen.add(id);
        }
      }
    }
    if (!walk.completed) {
      console.warn(
        `${LOG} enumeration stopped early after ${walk.pages} page(s) (${walk.reason}); the missing ids cannot be trusted for deletion`
      );
      return null;
    }
    return seen;
  }
  /** Logs why the stored index is being thrown away. */
  announce(previous, next, changes) {
    if (!changes.rebuild) {
      return;
    }
    const reasons = [];
    if (changes.scopeChanged) {
      reasons.push(`scope ${previous.scope} -> ${next.scope}`);
    }
    if (changes.contentChanged) {
      reasons.push(`content ${previous.content} -> ${next.content}`);
    }
    if (changes.extractChanged) {
      reasons.push(`extractor ${previous.extract} -> ${next.extract}`);
    }
    console.log(
      reasons.length > 0 ? `${LOG} rebuilding the index: ${reasons.join(", ")}` : `${LOG} rebuilding the index as requested`
    );
  }
};
function messageOf2(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}
function metadataString(metadata, key) {
  if (metadata == null || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const value = metadata[key];
  return typeof value === "string" && value !== "" ? value : null;
}
export {
  EXTRACT_VERSION,
  ReadwiseReaderConnector as default
};
//# sourceMappingURL=main.js.map
