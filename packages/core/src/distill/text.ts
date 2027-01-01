// Prompt-text heuristics for the Tier-1 intent field — docs/ARCHITECTURE.md §2.2.

/**
 * Blocks the harness injects into user-role text. The whole block goes,
 * content included: none of it is something the human typed as a request.
 */
const INJECTED_BLOCKS = [
  "system-reminder",
  "command-name",
  "command-message",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
  "pasted_content",
  "pasted-content",
  "user-memory-input",
  "task-notification",
  // Desktop-app events delivered as user turns.
  "side-sessions-event",
  "cross-session-message",
  "agent-message",
  "ci-monitor-event",
];
// Closing tags may carry attributes too: the desktop app writes
// `</pasted_content id="…">` (seen in a real transcript, Week 3).
const INJECTED_RE = new RegExp(
  `<(${INJECTED_BLOCKS.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?</\\1(?:\\s[^>]*)?>`,
  "gi",
);
/** An opening tag that never closes (truncated paste): drop it and everything after. */
const UNCLOSED_RE = new RegExp(`<(?:${INJECTED_BLOCKS.join("|")})(?:\\s[^>]*)?>[\\s\\S]*$`, "i");
/** Stray closing tags. */
const STRAY_CLOSE_RE = new RegExp(`</(?:${INJECTED_BLOCKS.join("|")})(?:\\s[^>]*)?>`, "gi");
/** Pasted blocks: what the user pasted, closed or (truncated) not. */
const PASTED_RE =
  /<(pasted_content|pasted-content)(?:\s[^>]*)?>([\s\S]*?)(?:<\/\1(?:\s[^>]*)?>|$)/gi;
/** Slash-command args are what the user actually typed: keep the text, drop the tags. */
const COMMAND_ARGS_RE = /<\/?command-args>/gi;

/** Messages the host app writes into the user turn. */
const HARNESS_TEXT = [
  /^The app was quit while you were working\b/i,
  /^Please continue from where you left off\b/i,
  /^\[Request interrupted by user/i,
];

/**
 * A session started by another session opens with a fixed preamble; the
 * actual request follows the "Task:" line.
 */
const HANDOFF_PREAMBLE = /^Background \(from the session that started this one\):/;

export function cleanPrompt(text: string): string {
  let out = text
    .replace(INJECTED_RE, " ")
    .replace(UNCLOSED_RE, " ")
    .replace(STRAY_CLOSE_RE, " ")
    .replace(COMMAND_ARGS_RE, "");
  out = out.trim();
  if (HANDOFF_PREAMBLE.test(out)) {
    const task = out.match(/\n\s*Task:\s*\n([\s\S]*)/);
    if (task?.[1]) out = task[1].trim();
  }
  return out;
}

/**
 * The text the user pasted, cleaned like a prompt. When a message is nothing
 * but a paste, the paste *is* the request; cleanPrompt drops it with the
 * other injected blocks, so callers fall back to this.
 */
export function pastedText(text: string): string {
  const parts = [...text.matchAll(PASTED_RE)].map((m) => cleanPrompt(m[2] ?? ""));
  return parts.filter(Boolean).join("\n").trim();
}

const ACK_RE = /^(yes|ok|okay|continue|go|y)\b/i;
export const MIN_INTENT_CHARS = 20;
/** An ack prefix followed by at most this much text is still just an ack. */
const ACK_TAIL_MAX = 30;

/** Worth considering as intent: not an acknowledgement, not harness noise, long enough. */
export function isSubstantive(cleaned: string, minChars = MIN_INTENT_CHARS): boolean {
  if (cleaned.length < minChars) return false;
  // "Yes, set it up" is an acknowledgement; "Go through src/auth and add rate
  // limiting" is a request. Only reject an ack prefix with little after it.
  if (ACK_RE.test(cleaned) && cleaned.replace(ACK_RE, "").trim().length <= ACK_TAIL_MAX) {
    return false;
  }
  return !HARNESS_TEXT.some((re) => re.test(cleaned));
}

/** Up to the first end punctuation; "e.g." / "i.e." / "etc." / "vs." / "cf." don't end a sentence. */
const SENTENCE = /^.*?(?<!\b(?:e\.g|i\.e|etc|vs|cf))[.!?](?=\s|$)/i;
/** A line that starts a markdown block: heading, list item, blockquote, code fence or table row. */
const BLOCK_LINE = /^\s*(?:#{1,6}(?:\s|$)|(?:[-*+]|\d+[.)])\s|>|```|~~~|\|)/;

const oneSpace = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The first line that reads like prose, without its list or quote marker:
 * skips markdown headings and label lines ending in ":".
 */
function firstProseLine(text: string): { line: string; following: string[] } {
  const raw = text.split("\n");
  const lines = raw
    .map((l, at) => ({ at, line: l.replace(/^\s*(?:[-*>]|\d+[.)])\s+/, "").trim() }))
    .filter((l) => l.line);
  const found = lines.find((l) => !l.line.startsWith("#") && !l.line.endsWith(":")) ?? lines[0];
  return found
    ? { line: found.line, following: raw.slice(found.at + 1) }
    : { line: "", following: [] };
}

/** First sentence of the first line that reads like prose. */
export function firstSentence(text: string): string {
  const { line } = firstProseLine(text);
  return oneSpace(line.match(SENTENCE)?.[0] ?? line);
}

/** The sentences from the first prose line on, up to the next markdown block. */
function* sentences(text: string): Generator<string> {
  const { line, following } = firstProseLine(text);
  let rest = line;
  for (let i = 0; ; i++) {
    while (rest) {
      const sentence = rest.match(SENTENCE)?.[0] ?? rest;
      yield oneSpace(sentence);
      rest = rest.slice(sentence.length).trim();
    }
    const next = following[i];
    if (next === undefined || BLOCK_LINE.test(next)) return;
    rest = next.trim();
  }
}

/**
 * firstSentence, plus the whole sentences after it while the total stays within
 * `max`. A sentence without end punctuation is the last one taken. A first
 * sentence over `max` is returned whole, for the caller to truncate.
 */
export function leadSentences(text: string, max: number): string {
  let out = "";
  for (const sentence of sentences(text)) {
    const joined = out ? `${out} ${sentence}` : sentence;
    if (out && joined.length > max) break;
    out = joined;
    if (!/[.!?]$/.test(sentence)) break;
  }
  return out;
}

const STOPWORDS = new Set(
  (
    "this that with from have what when where which would could should there their them they " +
    "then than into onto your yours about also just like make made need want please thanks " +
    "will been being were does done doing some more most other only over very each such here " +
    "file files code using used know think right going lets okay sure"
  ).split(" "),
);

/** Lower-cased content words (≥4 chars, not stopwords). */
export function contentWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const w of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w)) words.add(w);
  }
  return words;
}

/** Minimum content words before a prompt can count as a new topic. */
const NEW_TOPIC_MIN_WORDS = 6;
/** Max share of the prompt's words already in the session vocabulary. */
const NEW_TOPIC_MAX_OVERLAP = 0.15;

/**
 * A later prompt starts a new topic when it's long enough to stand alone and
 * shares almost no vocabulary with the session so far (intent prompt,
 * follow-up prompts on that topic, edited file paths).
 */
export function isNewTopic(candidate: string, vocabulary: ReadonlySet<string>): boolean {
  const words = contentWords(candidate);
  if (words.size < NEW_TOPIC_MIN_WORDS) return false;
  let shared = 0;
  for (const w of words) if (vocabulary.has(w)) shared++;
  return shared / words.size < NEW_TOPIC_MAX_OVERLAP;
}

const TAG_OPEN = "[REDACTED:";

/**
 * Truncate to `max` UTF-16 units with an ellipsis, without splitting a
 * surrogate pair or a `[REDACTED:<rule>]` tag. A half tag is no longer a tag:
 * the egress gate would read `password: [REDACTED:sec…` as an unredacted
 * value and block the whole card.
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = Math.max(0, max - 1);
  // End at a word boundary when one is near: a cut mid-word can turn
  // "token: createGithubTokenProvider" into a fragment the egress gate reads
  // as a secret, and blocks the whole card (review, Nov 2026).
  if (!/\s/.test(text[cut] ?? " ")) {
    const space = text.slice(0, cut).search(/\s\S*$/);
    if (space >= Math.floor(cut * 0.6)) cut = space;
  }
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  const open = cut > 0 ? text.lastIndexOf(TAG_OPEN, cut - 1) : -1;
  if (open !== -1) {
    const close = text.indexOf("]", open);
    if (close === -1 || close >= cut) cut = open;
  }
  return `${text.slice(0, cut).trimEnd()}…`;
}
