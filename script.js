/*
 * Search Strategy Diff — script.js
 *
 * Compares two versions of a bibliographic database search strategy.
 * Everything runs locally in the browser; nothing is sent anywhere.
 *
 * File layout
 *   1. Settings and constants
 *   2. Line preparation        (splitting, normalisation of ignored formatting)
 *   3. Diff engine             (Myers diff, used for lines and for tokens)
 *   4. Word-level comparison   (search-syntax-aware tokeniser, line pairing)
 *   5. compareStrategies()     (the single entry point producing a result model)
 *   6. Exports                 (plain text and HTML report)
 *   7. Example strategies
 *   8. User interface          (DOM only; never runs in Node)
 *
 * Sections 1-7 contain no DOM access, so they can be tested in Node
 * (see tests/run-tests.js).
 *
 * The tool never interprets or rewrites search syntax. Operators, brackets,
 * field tags and truncation symbols are treated as ordinary text.
 */
'use strict';

/* ========================================================================
 * 1. SETTINGS AND CONSTANTS
 * ====================================================================== */

const APP_VERSION = '1.0.0';

/** Default comparison settings (also used by the Reset button). */
const DEFAULT_OPTIONS = Object.freeze({
  mode: 'word',              // 'line' | 'word'
  trimWhitespace: true,      // ignore leading/trailing spaces and tabs
  collapseSpaces: true,      // treat runs of spaces/tabs as one space
  ignoreLineEndings: true,   // CRLF, LF and CR all count as the same line break
  ignoreBlankLines: false,   // drop empty lines from the comparison
  ignoreLineLabels: false,   // ignore a leading line number such as "12", "12." or "#12"
  checkParentheses: false,   // optional check for unmatched parentheses (off by default)
  parenScope: 'line'         // 'line' = each line stands alone, 'strategy' = parentheses may span lines
});

const MAX_FILE_BYTES = 5 * 1024 * 1024;   // upload limit
const MAX_CHARS = 5 * 1000 * 1000;        // per strategy
const MAX_LINES = 50000;                  // per strategy
const LARGE_INPUT_LINES = 5000;           // above this, warn that things may be slow
const MAX_DIFF_CELLS = 30 * 1000 * 1000;  // memory guard for the diff engine
const MAX_PAIRING_CELLS = 250000;         // guard for pairing deleted/added lines
const PAIRING_THRESHOLD = 0.4;            // minimum similarity to show two lines as "modified"
const CHAR_SIMILARITY_WEIGHT = 0.7;      // character-level similarity counts at 70 % (0.6 raw similarity qualifies)
const MAX_CHAR_PAIRING_CELLS = 20000;    // only use character similarity for blocks up to this many line pairs

/**
 * Optional leading line label: "12 ", "12. ", "12) ", "#12 ".
 * A label is not recognised when followed by a Boolean operator, so a body such as
 * "#1 OR #2" is never mistaken for a label plus text.
 */
const LINE_LABEL_RE = /^[ \t]*#?\d+[.):]?[ \t]+(?!(?:AND|OR|NOT)\b)/i;

/* ========================================================================
 * 2. LINE PREPARATION
 * ====================================================================== */

/**
 * Split text into physical lines. A single trailing line break does not create
 * an extra empty line.
 */
function splitLines(text, ignoreLineEndings) {
  const lines = ignoreLineEndings ? text.split(/\r\n|\r|\n/) : text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Remove spaces/tabs at both ends of a line (a trailing CR is left alone). */
function trimEdges(text) {
  return text.replace(/^[ \t]+|[ \t]+(?=\r?$)/g, '');
}

/**
 * Build the string used to decide whether two lines are "the same".
 * Only the formatting differences the user chose to ignore are removed.
 * Operators, punctuation, brackets and field tags are never touched.
 */
function normaliseForComparison(text, options) {
  let key = text;
  if (options.trimWhitespace) key = trimEdges(key);
  if (options.ignoreLineLabels) key = key.replace(LINE_LABEL_RE, '\u0001');
  if (options.collapseSpaces) key = key.replace(/[ \t]+/g, ' ');
  return key;
}

/**
 * Turn raw text into line records: { num, text, key }.
 * `num` is the 1-based physical line number in the user's input, so numbering is
 * preserved even when blank lines are skipped.
 */
function prepareLines(rawText, options) {
  const physical = splitLines(rawText, options.ignoreLineEndings);
  const records = [];
  let ignoredBlank = 0;
  physical.forEach((text, index) => {
    if (options.ignoreBlankLines && text.trim() === '') {
      ignoredBlank++;
      return;
    }
    records.push({ num: index + 1, text, key: normaliseForComparison(text, options) });
  });
  return { physicalCount: physical.length, records, ignoredBlank };
}

/** Describe the line-ending convention of a text: 'CRLF', 'LF', 'CR', 'mixed' or 'none'. */
function detectLineEndings(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  const cr = (text.match(/\r/g) || []).length - crlf;
  const kinds = [crlf > 0, lf > 0, cr > 0].filter(Boolean).length;
  if (kinds === 0) return 'none';
  if (kinds > 1) return 'mixed';
  return crlf > 0 ? 'CRLF' : lf > 0 ? 'LF' : 'CR';
}

/* ========================================================================
 * 3. DIFF ENGINE
 * ====================================================================== */

/**
 * Myers O(ND) diff of two arrays of strings.
 * Returns an array of operations { type: 'eq' | 'del' | 'add', aIdx, bIdx } in order,
 * or null when the memory budget is exceeded.
 */
function myersCore(a, b, maxCells) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((_, j) => ({ type: 'add', aIdx: -1, bIdx: j }));
  if (m === 0) return a.map((_, i) => ({ type: 'del', aIdx: i, bIdx: -1 }));

  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let cells = 0;
  let finalD = -1;

  search:
  for (let d = 0; d <= max; d++) {
    cells += 2 * d + 3;
    if (cells > maxCells) return null;
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { finalD = d; break search; }
    }
  }

  // Walk back through the saved states to recover the edit script.
  const ops = [];
  let x = n;
  let y = m;
  for (let d = finalD; d >= 0; d--) {
    const vv = trace[d];
    const base = off - d - 1;
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && vv[off + k - 1 - base] < vv[off + k + 1 - base])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = vv[off + prevK - base];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: 'eq', aIdx: x - 1, bIdx: y - 1 });
      x--; y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ type: 'add', aIdx: -1, bIdx: y - 1 });
      else ops.push({ type: 'del', aIdx: x - 1, bIdx: -1 });
    }
    x = prevX; y = prevY;
  }
  return ops.reverse();
}

/**
 * Diff two string arrays. Common leading/trailing items are stripped first (cheap and
 * very effective for search strategies, which usually change in a few places).
 * Returns { ops, exact }. If the input is too large to diff exactly, `exact` is false and
 * the differing middle section is reported as one deletion block plus one addition block.
 */
function diffSequences(a, b, maxCells) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'eq', aIdx: i, bIdx: i });

  let exact = true;
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  let mid = myersCore(midA, midB, maxCells === undefined ? MAX_DIFF_CELLS : maxCells);
  if (mid === null) {
    exact = false;
    mid = midA.map((_, i) => ({ type: 'del', aIdx: i, bIdx: -1 }))
      .concat(midB.map((_, j) => ({ type: 'add', aIdx: -1, bIdx: j })));
  }
  mid.forEach((op) => {
    ops.push({
      type: op.type,
      aIdx: op.aIdx < 0 ? -1 : op.aIdx + start,
      bIdx: op.bIdx < 0 ? -1 : op.bIdx + start
    });
  });

  const tailA = endA;
  const tailB = endB;
  for (let i = 0; i < a.length - tailA; i++) ops.push({ type: 'eq', aIdx: tailA + i, bIdx: tailB + i });
  return { ops, exact };
}

/* ========================================================================
 * 4. WORD-LEVEL COMPARISON
 * ====================================================================== */

/**
 * Tokeniser tuned for database search syntax. Tags are recognised by SHAPE (rules), never from a
 * list of known tags, so unfamiliar tags work too. Every token is compared exactly, so any change
 * to an operator, bracket, quote, truncation symbol or field tag is visible. Rules, in priority order:
 *
 *   1 whitespace run             "  "
 *   2 bracketed tag              [tiab]  [MeSH Terms]  [Title/Abstract]  [tiab:~3]   (PubMed etc.)
 *   3 Ovid field suffix          .ti,ab.   .mp.   .pt.   .ti,ab,kf.
 *   4 colon field suffix         :ti,ab,kw   :ti   (Embase.com, Cochrane Library)
 *   5 field code with "="        TS=   TI=   AB=   PY=   (Web of Science)
 *   6 numbered line reference    #12
 *   7 word, with truncation      diabet*   wom?n   adj3   type-2   colo$r   TI   AB   TITLE-ABS-KEY
 *   8 anything else              one character each: ( ) " / , : - etc.
 *
 * EBSCOhost codes (TI, AB, MH, SU ...) and Scopus codes (TITLE-ABS-KEY, AUTH, PUBYEAR ...) need no
 * special rule: they are already single word tokens under rule 7.
 */
const TOKEN_RE = new RegExp([
  '[^\\S\\n]+',                                                       // 1
  '\\[[^\\]\\n]*\\]',                                                // 2
  '\\.[a-zA-Z]{1,3}(?:,[a-zA-Z]{1,3})*\\.',                              // 3
  ':[a-zA-Z]{1,4}(?:,[a-zA-Z]{1,4})*(?![\\p{L}\\p{N}_])',                  // 4
  '[a-zA-Z]{2,3}=',                                                    // 5
  '#\\d+',                                                             // 6
  "[\\p{L}\\p{N}_*?$]+(?:[-'\\u2019][\\p{L}\\p{N}_*?$]+)*",             // 7
  '[\\s\\S]'                                                           // 8
].join('|'), 'gu');

const WHITESPACE_TOKEN_RE = /^[^\S\n]+$/;

/**
 * Split a line into comparison tokens: { text, key, ws }.
 * `key` is what is compared; `text` is what is displayed.
 */
function tokenizeLine(text, options) {
  let rest = text;
  const tokens = [];
  if (options.trimWhitespace) rest = trimEdges(rest);
  if (options.ignoreLineLabels) {
    const label = LINE_LABEL_RE.exec(rest);
    if (label) {
      tokens.push({ text: label[0], key: '\u0001label', ws: false });
      rest = rest.slice(label[0].length);
    }
  }
  const parts = rest.match(TOKEN_RE) || [];
  parts.forEach((part) => {
    const ws = WHITESPACE_TOKEN_RE.test(part);
    tokens.push({ text: part, key: ws && options.collapseSpaces ? ' ' : part, ws });
  });
  return tokens;
}

/** Append a piece of text to a segment list, merging neighbours of the same type. */
function pushSegment(segments, type, text, ws) {
  const last = segments[segments.length - 1];
  if (last && last.type === type) {
    last.text += text;
    last.ws = last.ws && ws;
  } else {
    segments.push({ type, text, ws });
  }
}

/**
 * A diff can often place an inserted/deleted run in several equivalent positions, e.g. when
 * the run starts or ends with a token that also appears next to it ("A OR B" + "OR C").
 * Slide each such run to the position that reads most naturally: starting with a space
 * and ending on a non-space token, so a new term reads as " OR \"new term\"[tiab]".
 * This only chooses between equivalent diffs; it never changes what is reported as different.
 */
function slideChangeRuns(ops, aKeys, bKeys) {
  const isWs = (key) => WHITESPACE_TOKEN_RE.test(key);
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'eq') { i++; continue; }
    const type = ops[i].type;
    let j = i;
    while (j + 1 < ops.length && ops[j + 1].type === type) j++;
    const boundedByEq = (i === 0 || ops[i - 1].type === 'eq') && (j === ops.length - 1 || ops[j + 1].type === 'eq');
    if (boundedByEq) {
      const field = type === 'add' ? 'bIdx' : 'aIdx';
      const seq = type === 'add' ? bKeys : aKeys;
      const left = () => {
        if (i === 0 || ops[i - 1].type !== 'eq') return false;
        const s = ops[i][field];
        const e = ops[j][field];
        if (seq[s - 1] !== seq[e]) return false;
        const eqOp = ops[i - 1];
        eqOp[field] = e;
        for (let k = i; k <= j; k++) ops[k][field]--;
        ops.splice(i - 1, 1);
        ops.splice(j, 0, eqOp);
        i--; j--;
        return true;
      };
      const right = () => {
        if (j === ops.length - 1 || ops[j + 1].type !== 'eq') return false;
        const s = ops[i][field];
        const e = ops[j][field];
        if (seq[s] !== seq[e + 1]) return false;
        const eqOp = ops[j + 1];
        eqOp[field] = s;
        for (let k = i; k <= j; k++) ops[k][field]++;
        ops.splice(j + 1, 1);
        ops.splice(i, 0, eqOp);
        i++; j++;
        return true;
      };
      const score = () => (isWs(seq[ops[i][field]]) ? 2 : 0) + (isWs(seq[ops[j][field]]) ? 0 : 1);
      let shifts = 0;
      while (left()) shifts++;
      let best = score();
      let bestAt = 0;
      let steps = 0;
      while (right()) {
        steps++;
        const sc = score();
        if (sc > best) { best = sc; bestAt = steps; }
      }
      while (steps > bestAt) { left(); steps--; }
    }
    i = j + 1;
  }
}

/**
 * Word-level diff of two lines.
 * Returns:
 *   oldSegs / newSegs  lists of { type: 'eq' | 'del' | 'add', text, ws } for display
 *   changed            true if any token differs
 *   whitespaceOnly     true if every difference is whitespace
 *   exact              false if the diff had to be simplified
 */
function diffLinePair(aText, bText, options) {
  const aTokens = tokenizeLine(aText, options);
  const bTokens = tokenizeLine(bText, options);
  const aKeys = aTokens.map((t) => t.key);
  const bKeys = bTokens.map((t) => t.key);
  const { ops, exact } = diffSequences(aKeys, bKeys);
  if (exact) slideChangeRuns(ops, aKeys, bKeys);

  const oldSegs = [];
  const newSegs = [];
  const inlineSegs = [];   // old and new combined in one sequence (used by the text export)
  let changed = false;
  let allWhitespace = true;
  ops.forEach((op) => {
    if (op.type === 'eq') {
      pushSegment(oldSegs, 'eq', aTokens[op.aIdx].text, false);
      pushSegment(newSegs, 'eq', bTokens[op.bIdx].text, false);
      pushSegment(inlineSegs, 'eq', bTokens[op.bIdx].text, false);
    } else if (op.type === 'del') {
      const t = aTokens[op.aIdx];
      pushSegment(oldSegs, 'del', t.text, t.ws);
      pushSegment(inlineSegs, 'del', t.text, t.ws);
      changed = true;
      if (!t.ws) allWhitespace = false;
    } else {
      const t = bTokens[op.bIdx];
      pushSegment(newSegs, 'add', t.text, t.ws);
      pushSegment(inlineSegs, 'add', t.text, t.ws);
      changed = true;
      if (!t.ws) allWhitespace = false;
    }
  });
  return { oldSegs, newSegs, inlineSegs, changed, whitespaceOnly: changed && allWhitespace, exact };
}

/** Multiset of non-whitespace token keys, used to judge how similar two lines are. */
function buildWordBag(tokens) {
  const bag = new Map();
  tokens.forEach((t) => {
    if (!t.ws) bag.set(t.key, (bag.get(t.key) || 0) + 1);
  });
  return bag;
}

/** Jaccard similarity of two word bags (0 = nothing shared, 1 = identical). */
function bagSimilarity(bagA, bagB) {
  let shared = 0;
  let total = 0;
  bagA.forEach((countA, key) => {
    const countB = bagB.get(key) || 0;
    shared += Math.min(countA, countB);
    total += Math.max(countA, countB);
  });
  bagB.forEach((countB, key) => {
    if (!bagA.has(key)) total += countB;
  });
  return total === 0 ? 0 : shared / total;
}

/** Multiset of character pairs of a line (spaces ignored); catches near-identical lines whose words differ. */
function buildBigramBag(text) {
  const compact = text.replace(/\s+/g, '');
  const bag = new Map();
  for (let i = 0; i + 1 < compact.length; i++) {
    const pair = compact.substr(i, 2);
    bag.set(pair, (bag.get(pair) || 0) + 1);
  }
  return bag;
}

/** Dice coefficient of two bigram bags (0 = nothing shared, 1 = identical). */
function bigramSimilarity(bagA, bagB) {
  let shared = 0;
  let totalA = 0;
  let totalB = 0;
  bagA.forEach((countA, key) => {
    totalA += countA;
    shared += Math.min(countA, bagB.get(key) || 0);
  });
  bagB.forEach((countB) => { totalB += countB; });
  return totalA + totalB === 0 ? 0 : (2 * shared) / (totalA + totalB);
}

/**
 * Within one block of changed lines, decide which deleted line corresponds to which added
 * line. Pairs are only formed between sufficiently similar lines and never cross, so the
 * original order is preserved. Unpaired lines stay as plain deletions / additions.
 * Returns items in display order: { kind: 'del', a } | { kind: 'add', b } | { kind: 'mod', a, b }.
 */
function pairChangedLines(dels, adds, options) {
  const n = dels.length;
  const m = adds.length;
  const plain = () => dels.map((a) => ({ kind: 'del', a })).concat(adds.map((b) => ({ kind: 'add', b })));
  if (n === 0 || m === 0 || n * m > MAX_PAIRING_CELLS) return plain();

  const delBags = dels.map((rec) => buildWordBag(tokenizeLine(rec.text, options)));
  const addBags = adds.map((rec) => buildWordBag(tokenizeLine(rec.text, options)));
  // Character-level similarity rescues short lines whose words all differ slightly,
  // e.g. "diabetes[tiab]" vs "diabetestiab". Skipped for very large blocks to stay fast.
  const useChars = n * m <= MAX_CHAR_PAIRING_CELLS;
  const delChars = useChars ? dels.map((rec) => buildBigramBag(rec.text)) : null;
  const addChars = useChars ? adds.map((rec) => buildBigramBag(rec.text)) : null;
  const sim = new Float64Array(n * m);
  const score = new Float64Array((n + 1) * (m + 1));
  const width = m + 1;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let s = bagSimilarity(delBags[i - 1], addBags[j - 1]);
      if (useChars && s < PAIRING_THRESHOLD) {
        s = Math.max(s, CHAR_SIMILARITY_WEIGHT * bigramSimilarity(delChars[i - 1], addChars[j - 1]));
      }
      sim[(i - 1) * m + (j - 1)] = s;
      let best = Math.max(score[(i - 1) * width + j], score[i * width + (j - 1)]);
      if (s >= PAIRING_THRESHOLD) best = Math.max(best, score[(i - 1) * width + (j - 1)] + s);
      score[i * width + j] = best;
    }
  }

  const reversed = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const s = i > 0 && j > 0 ? sim[(i - 1) * m + (j - 1)] : 0;
    const here = score[i * width + j];
    if (i > 0 && j > 0 && s >= PAIRING_THRESHOLD && here === score[(i - 1) * width + (j - 1)] + s) {
      reversed.push({ kind: 'mod', a: dels[i - 1], b: adds[j - 1] });
      i--; j--;
    } else if (j > 0 && (i === 0 || here === score[i * width + (j - 1)])) {
      reversed.push({ kind: 'add', b: adds[j - 1] });
      j--;
    } else {
      reversed.push({ kind: 'del', a: dels[i - 1] });
      i--;
    }
  }
  return reversed.reverse();
}

/* ========================================================================
 * 4b. OPTIONAL PARENTHESIS CHECK
 * ====================================================================== */

/** Wording for each kind of problem found. */
const PAREN_MESSAGES = Object.freeze({
  'unmatched-close': 'unmatched ")"',
  'unclosed-open': 'unclosed "("',
  'unbalanced-quote': 'unbalanced quotation mark (parentheses after it on this line were not checked)'
});

/** Short wording for badges. */
const PAREN_SHORT = Object.freeze({
  'unmatched-close': 'unmatched )',
  'unclosed-open': 'unclosed (',
  'unbalanced-quote': 'unbalanced "'
});

/**
 * Find unmatched parentheses (and unbalanced straight quotation marks) in a list of line records.
 * This is an optional aid, not syntax validation: nothing is changed or interpreted.
 *
 *  - Text inside "double quotes" is skipped, because a parenthesis in a quoted phrase is
 *    normally literal text, e.g. "Diabetes Mellitus (Type 2)".
 *  - scope 'line': every line is checked on its own (suits Ovid, PubMed history, Web of Science).
 *    scope 'strategy': parentheses may open on one line and close on a later one.
 *
 * Each record gets a `marks` array [{ index, kind }] (0-based index into record.text).
 * Returns a flat list of issues [{ line, col, kind, char }] sorted by position (col is 1-based).
 */
function scanParentheses(records, scope) {
  let stack = [];
  const addMark = (rec, index, kind) => rec.marks.push({ index, kind });

  records.forEach((rec) => {
    rec.marks = [];
    let quoteStart = -1;
    for (let i = 0; i < rec.text.length; i++) {
      const ch = rec.text.charAt(i);
      if (ch === '"') {
        quoteStart = quoteStart < 0 ? i : -1;
      } else if (quoteStart < 0) {
        if (ch === '(') stack.push({ rec, index: i });
        else if (ch === ')') {
          if (stack.length > 0) stack.pop();
          else addMark(rec, i, 'unmatched-close');
        }
      }
    }
    if (quoteStart >= 0) addMark(rec, quoteStart, 'unbalanced-quote');
    if (scope !== 'strategy') {
      stack.forEach((open) => addMark(open.rec, open.index, 'unclosed-open'));
      stack = [];
    }
  });
  stack.forEach((open) => addMark(open.rec, open.index, 'unclosed-open'));

  const issues = [];
  records.forEach((rec) => {
    rec.marks.sort((x, y) => x.index - y.index);
    rec.marks.forEach((m) => {
      issues.push({ line: rec.num, col: m.index + 1, kind: m.kind, char: rec.text.charAt(m.index) });
    });
  });
  return issues;
}

/** One-line description of an issue for lists and exports. */
function describeParenIssue(issue) {
  return 'Line ' + issue.line + ', column ' + issue.col + ': ' + PAREN_MESSAGES[issue.kind] +
    (issue.changed ? ' \u2014 on an added or modified line' : '');
}

/**
 * Split display segments at marked characters so they can be rendered individually.
 * `shift` is the number of leading characters missing from the displayed text compared with
 * record.text (leading whitespace removed by "ignore leading/trailing whitespace").
 * Every returned segment has `parts: [{ text, mark }]`; `mark` is a PAREN_MESSAGES key or null.
 */
function splitSegmentsByMarks(segments, marks, shift) {
  const list = (marks || []).map((m) => ({ index: m.index - shift, kind: m.kind }))
    .sort((x, y) => x.index - y.index);
  let pos = 0;
  let mi = 0;
  return segments.map((seg) => {
    const parts = [];
    const end = pos + seg.text.length;
    let cursor = 0;
    while (mi < list.length && list[mi].index < end) {
      const m = list[mi++];
      if (m.index < pos) continue;
      const rel = m.index - pos;
      if (rel > cursor) parts.push({ text: seg.text.slice(cursor, rel), mark: null });
      parts.push({ text: seg.text.charAt(rel), mark: m.kind });
      cursor = rel + 1;
    }
    if (cursor < seg.text.length) parts.push({ text: seg.text.slice(cursor), mark: null });
    pos = end;
    return Object.assign({}, seg, { parts });
  });
}

/** A single unchanged-style segment for a whole line. */
function plainSegments(text) {
  return [{ type: 'eq', text, ws: false }];
}

/** Characters hidden at the start of a line's display text by the trim setting. */
function leadingShift(record, options) {
  return options.trimWhitespace ? record.text.length - record.text.replace(/^[ \t]+/, '').length : 0;
}

/* ========================================================================
 * 5. compareStrategies()
 * ====================================================================== */

/**
 * Compare two strategies.
 *
 * @param {string} originalText
 * @param {string} revisedText
 * @param {object} [userOptions]  overrides for DEFAULT_OPTIONS
 * @returns {object} Either { error: string } or a result model:
 *   {
 *     options, generatedAt, identical, identicalIgnoringFormatting, paren (null unless the check is on),
 *     stats:   { originalLines, revisedLines, added, deleted, unchanged, modifiedPairs,
 *                formattingOnly, ignoredBlankOriginal, ignoredBlankRevised },
 *     notices: [{ level: 'info' | 'warning' | 'success', text }],
 *     rows:    [ { kind: 'eq',  a, b, formattingDiffers }
 *              | { kind: 'del', a }
 *              | { kind: 'add', b }
 *              | { kind: 'mod', a, b, oldSegs, newSegs, inlineSegs, whitespaceOnly } ]
 *   }
 *   where a / b are line records { num, text, key }.
 */
function compareStrategies(originalText, revisedText, userOptions) {
  const options = Object.assign({}, DEFAULT_OPTIONS, userOptions || {});
  const original = typeof originalText === 'string' ? originalText : '';
  const revised = typeof revisedText === 'string' ? revisedText : '';

  if (original.trim() === '' && revised.trim() === '') {
    return { error: 'Both strategies are empty. Paste or upload an original and a revised strategy, or load an example.' };
  }
  if (original.trim() === '') return { error: 'The original strategy is empty. Paste or upload it before comparing.' };
  if (revised.trim() === '') return { error: 'The revised strategy is empty. Paste or upload it before comparing.' };
  if (original.length > MAX_CHARS || revised.length > MAX_CHARS) {
    return { error: 'One of the strategies is larger than ' + MAX_CHARS.toLocaleString('en-US') + ' characters, which is more than this tool will compare.' };
  }

  const a = prepareLines(original, options);
  const b = prepareLines(revised, options);
  if (a.physicalCount > MAX_LINES || b.physicalCount > MAX_LINES) {
    return { error: 'One of the strategies has more than ' + MAX_LINES.toLocaleString('en-US') + ' lines, which is more than this tool will compare.' };
  }
  if (a.records.length === 0 || b.records.length === 0) {
    return { error: 'After ignoring blank lines, one of the strategies has no content left to compare.' };
  }

  const notices = [];
  const { ops, exact } = diffSequences(a.records.map((r) => r.key), b.records.map((r) => r.key));
  if (!exact) {
    notices.push({ level: 'warning', text: 'The strategies are very different in size, so the line comparison was simplified: the differing section is shown as one block of deletions followed by one block of additions.' });
  }

  // Group the diff operations into rows. Consecutive deletions/additions form a "change block".
  const rows = [];
  let pendingDel = [];
  let pendingAdd = [];
  let simplifiedWordDiff = false;

  const flushBlock = () => {
    if (pendingDel.length === 0 && pendingAdd.length === 0) return;
    const items = options.mode === 'word'
      ? pairChangedLines(pendingDel, pendingAdd, options)
      : pendingDel.map((rec) => ({ kind: 'del', a: rec })).concat(pendingAdd.map((rec) => ({ kind: 'add', b: rec })));
    items.forEach((item) => {
      if (item.kind === 'mod') {
        const pair = diffLinePair(item.a.text, item.b.text, options);
        if (!pair.exact) simplifiedWordDiff = true;
        rows.push({
          kind: 'mod', a: item.a, b: item.b,
          oldSegs: pair.oldSegs, newSegs: pair.newSegs, inlineSegs: pair.inlineSegs, whitespaceOnly: pair.whitespaceOnly
        });
      } else {
        rows.push(item);
      }
    });
    pendingDel = [];
    pendingAdd = [];
  };

  ops.forEach((op) => {
    if (op.type === 'eq') {
      flushBlock();
      const ra = a.records[op.aIdx];
      const rb = b.records[op.bIdx];
      rows.push({ kind: 'eq', a: ra, b: rb, formattingDiffers: ra.text !== rb.text });
    } else if (op.type === 'del') {
      pendingDel.push(a.records[op.aIdx]);
    } else {
      pendingAdd.push(b.records[op.bIdx]);
    }
  });
  flushBlock();

  if (simplifiedWordDiff) {
    notices.push({ level: 'warning', text: 'At least one very long line was too different to compare word by word; it is shown as a full deletion and a full addition.' });
  }

  // Statistics.
  const stats = {
    originalLines: a.physicalCount,
    revisedLines: b.physicalCount,
    added: 0, deleted: 0, unchanged: 0, modifiedPairs: 0, formattingOnly: 0,
    ignoredBlankOriginal: a.ignoredBlank,
    ignoredBlankRevised: b.ignoredBlank
  };
  rows.forEach((row) => {
    if (row.kind === 'eq') {
      stats.unchanged++;
      if (row.formattingDiffers) stats.formattingOnly++;
    } else if (row.kind === 'del') {
      stats.deleted++;
    } else if (row.kind === 'add') {
      stats.added++;
    } else {
      stats.deleted++;
      stats.added++;
      stats.modifiedPairs++;
    }
  });

  // Optional parenthesis check.
  let paren = null;
  if (options.checkParentheses) {
    const scope = options.parenScope === 'strategy' ? 'strategy' : 'line';
    const issuesOriginal = scanParentheses(a.records, scope);
    const issuesRevised = scanParentheses(b.records, scope);
    const changedLines = new Set();
    rows.forEach((row) => { if (row.kind === 'add' || row.kind === 'mod') changedLines.add(row.b.num); });
    issuesRevised.forEach((issue) => { issue.changed = changedLines.has(issue.line); });
    paren = { scope, original: issuesOriginal, revised: issuesRevised };
    const newCount = issuesRevised.filter((i) => i.changed).length;
    const scopeText = scope === 'strategy' ? 'whole strategy' : 'each line on its own';
    if (issuesOriginal.length + issuesRevised.length === 0) {
      notices.push({ level: 'success', text: 'Parenthesis check (' + scopeText + '): no unmatched parentheses or quotation marks found in either strategy.' });
    } else {
      notices.push({
        level: 'warning',
        text: 'Parenthesis check (' + scopeText + '): ' + issuesRevised.length + ' issue' + (issuesRevised.length === 1 ? '' : 's') +
          ' in the revised strategy (' + newCount + ' on added or modified lines) and ' + issuesOriginal.length +
          ' in the original. Affected characters are underlined and listed below.'
      });
    }
  }

  // Notices about the input itself.
  const endingsA = detectLineEndings(original);
  const endingsB = detectLineEndings(revised);
  if (endingsA !== endingsB && endingsA !== 'none' && endingsB !== 'none') {
    notices.push({
      level: 'info',
      text: 'Line endings differ (original: ' + endingsA + ', revised: ' + endingsB + '). ' +
        (options.ignoreLineEndings
          ? 'This is ignored, as set.'
          : 'Because "ignore line endings" is off, carriage returns are treated as part of each line and shown as \u240D.')
    });
  }
  if (stats.ignoredBlankOriginal + stats.ignoredBlankRevised > 0) {
    notices.push({
      level: 'info',
      text: 'Blank lines ignored: ' + stats.ignoredBlankOriginal + ' in the original, ' + stats.ignoredBlankRevised + ' in the revised strategy. Line numbers still refer to the text as entered.'
    });
  }
  if (Math.max(a.physicalCount, b.physicalCount) > LARGE_INPUT_LINES) {
    notices.push({ level: 'info', text: 'This is a very large strategy. Use "Hide unchanged lines" to focus on the differences.' });
  }
  if (options.ignoreLineLabels) {
    notices.push({ level: 'info', text: 'Leading line numbers were ignored when matching lines. References to other lines inside a line (e.g. "#3 AND #4") are still compared as written, so renumbering can still appear as changes.' });
  }

  const identical = stats.added === 0 && stats.deleted === 0 && stats.formattingOnly === 0;
  const identicalIgnoringFormatting = stats.added === 0 && stats.deleted === 0 && stats.formattingOnly > 0;
  if (identical) {
    notices.unshift({ level: 'success', text: 'The two strategies are identical.' });
  } else if (identicalIgnoringFormatting) {
    notices.unshift({
      level: 'success',
      text: 'No differences in content. ' + stats.formattingOnly + ' line' + (stats.formattingOnly === 1 ? ' differs' : 's differ') +
        ' only in formatting that you chose to ignore (spaces, tabs or line endings); these lines are marked below.'
    });
  }

  return { options, generatedAt: new Date(), identical, identicalIgnoringFormatting, stats, notices, rows, paren };
}

/* ========================================================================
 * 6. EXPORTS (plain text and HTML report)
 * ====================================================================== */

/** Make carriage returns visible when they are being compared. */
function visibleText(text) {
  return text.replace(/\r/g, '\u240D');
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Human-readable list of the settings used, for the exports. */
function describeOptions(options) {
  const ignored = [];
  if (options.trimWhitespace) ignored.push('leading/trailing whitespace');
  if (options.collapseSpaces) ignored.push('repeated spaces');
  if (options.ignoreLineEndings) ignored.push('line endings');
  if (options.ignoreBlankLines) ignored.push('blank lines');
  if (options.ignoreLineLabels) ignored.push('leading line numbers');
  return {
    mode: options.mode === 'word' ? 'Word-level' : 'Line-by-line',
    ignored: ignored.length ? ignored.join(', ') : 'nothing (exact comparison)',
    parentheses: options.checkParentheses ? 'on (' + (options.parenScope === 'strategy' ? 'whole strategy' : 'per line') + ')' : 'off'
  };
}

/** Pad a line number for column alignment in the text export. */
function padNumber(num, width) {
  const s = num === undefined ? '' : String(num);
  return ' '.repeat(Math.max(0, width - s.length)) + s;
}

/** Inline markup used in the text export: [-deleted-] and {+added+}. */
function segmentsToMarkedText(segments) {
  return segments.map((s) => {
    const t = visibleText(s.text);
    if (s.type === 'del') return '[-' + t + '-]';
    if (s.type === 'add') return '{+' + t + '+}';
    return t;
  }).join('');
}

/** Plain-text export of a result. */
function formatResultAsText(result) {
  const { stats, rows, options } = result;
  const desc = describeOptions(options);
  const width = String(Math.max(stats.originalLines, stats.revisedLines, 1)).length;
  const out = [];
  out.push('SEARCH STRATEGY DIFF');
  out.push('Generated: ' + result.generatedAt.toISOString());
  out.push('Comparison mode: ' + desc.mode);
  out.push('Ignored differences: ' + desc.ignored);
  out.push('');
  out.push('Original lines: ' + stats.originalLines + ' | Revised lines: ' + stats.revisedLines +
    ' | Added: ' + stats.added + ' | Deleted: ' + stats.deleted + ' | Unchanged: ' + stats.unchanged);
  if (stats.formattingOnly > 0) out.push('Unchanged lines that differ only in ignored formatting: ' + stats.formattingOnly);
  result.notices.forEach((n) => out.push('Note: ' + n.text));
  if (result.paren) {
    out.push('');
    out.push('Parenthesis check (' + desc.parentheses + ')');
    [['Original', result.paren.original], ['Revised', result.paren.revised]].forEach(([label, list]) => {
      out.push('  ' + label + ': ' + (list.length === 0 ? 'no issues' : list.length + ' issue' + (list.length === 1 ? '' : 's')));
      list.forEach((issue) => out.push('    ' + describeParenIssue(issue)));
    });
  }
  out.push('');
  out.push('Legend: "-" deleted (original only), "+" added (revised only), blank = unchanged.');
  if (options.mode === 'word') out.push('        "~" shows a modified line with changes marked inline: [-deleted-] {+added+}.');
  out.push('Columns: marker, original line number, revised line number, text.');
  out.push('');

  const cols = (mark, na, nb, text) => mark + ' ' + padNumber(na, width) + ' ' + padNumber(nb, width) + ' | ' + visibleText(text);
  rows.forEach((row) => {
    if (row.kind === 'eq') {
      out.push(cols(' ', row.a.num, row.b.num, row.a.text));
    } else if (row.kind === 'del') {
      out.push(cols('-', row.a.num, undefined, row.a.text));
    } else if (row.kind === 'add') {
      out.push(cols('+', undefined, row.b.num, row.b.text));
    } else {
      out.push(cols('-', row.a.num, undefined, row.a.text));
      out.push(cols('+', undefined, row.b.num, row.b.text));
      const merged = segmentsToMarkedText(row.inlineSegs);
      out.push(cols('~', row.a.num, row.b.num, merged) + (row.whitespaceOnly ? '   (whitespace-only change)' : ''));
    }
  });
  return out.join('\n') + '\n';
}

/** Stylesheet embedded in the downloadable HTML report. */
const REPORT_CSS = [
  'body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:2rem auto;max-width:1100px;padding:0 1rem;color:#1f2328;background:#fff;line-height:1.45}',
  'h1{font-size:1.4rem;margin:0 0 .25rem}',
  '.meta,.note{color:#57606a;font-size:.9rem;margin:.15rem 0}',
  '.stats{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0}',
  '.stat{border:1px solid #d0d7de;border-radius:6px;padding:.4rem .8rem;min-width:7rem}',
  '.stat b{display:block;font-size:1.3rem}',
  '.legend span{display:inline-block;margin-right:1rem;font-size:.9rem}',
  'table{border-collapse:collapse;width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85rem}',
  'td{padding:2px 6px;vertical-align:top;border-top:1px solid #eaeef2}',
  'td.ln{width:3.2em;text-align:right;color:#6e7781;user-select:none}',
  'td.mk{width:1.4em;text-align:center;font-weight:700}',
  'td.tx{white-space:pre-wrap;overflow-wrap:anywhere}',
  'tr.del{background:#fdebd9}tr.del td.mk{color:#a94400}',
  'tr.add{background:#e3f1fb}tr.add td.mk{color:#005a8e}',
  'ins{background:#8fc9ee;text-decoration:none;font-weight:700}',
  'del{background:#f6bb8a;text-decoration:line-through}',
  '.badge{font-family:system-ui,sans-serif;font-size:.72rem;border:1px solid #afb8c1;border-radius:10px;padding:0 .45rem;margin-left:.5rem;color:#57606a;background:#fff}',
  '.orphan{background:#ffe36e;outline:2px solid #000;border-radius:2px;font-weight:700;text-decoration:underline wavy #000;text-underline-offset:3px}',
  '@media print{body{margin:0}}'
].join('\n');

function segmentsToHtml(segments, marks, shift) {
  return splitSegmentsByMarks(segments, marks, shift || 0).map((s) => {
    const t = s.parts.map((part) => {
      const text = escapeHtml(visibleText(part.text));
      return part.mark ? '<span class="orphan" title="' + escapeHtml(PAREN_MESSAGES[part.mark]) + '">' + text + '</span>' : text;
    }).join('');
    if (s.type === 'del') return '<del>' + t + '</del>';
    if (s.type === 'add') return '<ins>' + t + '</ins>';
    return t;
  }).join('');
}

/** Parenthesis-check section of the HTML report (empty string when the check was off). */
function parenReportHtml(result) {
  if (!result.paren) return '';
  const part = (label, list) => '<p class="note"><b>' + label + ':</b> ' + (list.length === 0 ? 'no issues' : '') + '</p>' +
    (list.length ? '<ul>' + list.map((i) => '<li>' + escapeHtml(describeParenIssue(i)) + '</li>').join('') + '</ul>' : '');
  return '<h2>Parenthesis check (' + escapeHtml(describeOptions(result.options).parentheses) + ')</h2>' +
    part('Original', result.paren.original) + part('Revised', result.paren.revised) + '\n';
}

/** Standalone, colour-coded HTML report. */
function formatResultAsHtml(result) {
  const { stats, rows, options } = result;
  const desc = describeOptions(options);
  const tr = (cls, na, nb, mark, markLabel, html) =>
    '<tr class="' + cls + '"><td class="ln">' + (na === undefined ? '' : na) + '</td><td class="ln">' +
    (nb === undefined ? '' : nb) + '</td><td class="mk" title="' + markLabel + '">' + mark + '</td><td class="tx">' + html + '</td></tr>';

  const body = [];
  rows.forEach((row) => {
    if (row.kind === 'eq') {
      const badge = row.formattingDiffers ? '<span class="badge">formatting differs (ignored)</span>' : '';
      body.push(tr('eq', row.a.num, row.b.num, '', 'unchanged', segmentsToHtml(plainSegments(row.a.text), row.a.marks, 0) + badge));
    } else if (row.kind === 'del') {
      body.push(tr('del', row.a.num, undefined, '\u2212', 'deleted', segmentsToHtml(plainSegments(row.a.text), row.a.marks, 0)));
    } else if (row.kind === 'add') {
      body.push(tr('add', undefined, row.b.num, '+', 'added', segmentsToHtml(plainSegments(row.b.text), row.b.marks, 0)));
    } else {
      const badge = row.whitespaceOnly ? '<span class="badge">whitespace only</span>' : '';
      body.push(tr('del', row.a.num, undefined, '\u2212', 'deleted', segmentsToHtml(row.oldSegs, row.a.marks, leadingShift(row.a, options))));
      body.push(tr('add', undefined, row.b.num, '+', 'added', segmentsToHtml(row.newSegs, row.b.marks, leadingShift(row.b, options)) + badge));
    }
  });

  const statBox = (label, value) => '<div class="stat"><b>' + value + '</b>' + label + '</div>';
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Search Strategy Diff report</title><style>\n' + REPORT_CSS + '\n</style></head><body>\n' +
    '<h1>Search Strategy Diff report</h1>\n' +
    '<p class="meta">Generated ' + escapeHtml(result.generatedAt.toISOString()) + ' &middot; Mode: ' + desc.mode +
    ' &middot; Ignored differences: ' + escapeHtml(desc.ignored) + '</p>\n' +
    result.notices.map((n) => '<p class="note">' + escapeHtml(n.text) + '</p>').join('\n') + '\n' + parenReportHtml(result) +
    '<div class="stats">' +
    statBox('Original lines', stats.originalLines) + statBox('Revised lines', stats.revisedLines) +
    statBox('Added', stats.added) + statBox('Deleted', stats.deleted) + statBox('Unchanged', stats.unchanged) +
    '</div>\n' +
    '<p class="legend"><span><ins>Added</ins> (+, blue)</span><span><del>Deleted</del> (&minus;, orange)</span><span>Unchanged (no marker)</span></p>\n' +
    '<table>\n<thead><tr><td class="ln">Orig.</td><td class="ln">Rev.</td><td class="mk"></td><td></td></tr></thead>\n<tbody>\n' +
    body.join('\n') + '\n</tbody></table>\n' +
    '<p class="note">Created with Search Strategy Diff. Search syntax is compared as plain text and is not validated.</p>\n' +
    '</body></html>\n';
}

/* ========================================================================
 * 7. EXAMPLE STRATEGIES
 * ====================================================================== */

/** Baseline PubMed-style strategy used by most examples. */
const BASE_PUBMED = [
  '#1 "Diabetes Mellitus, Type 2"[Mesh]',
  '#2 "type 2 diabetes"[tiab] OR "type II diabetes"[tiab] OR T2DM[tiab] OR "non-insulin dependent diabetes"[tiab]',
  '#3 #1 OR #2',
  '#4 "Exercise"[Mesh] OR "Exercise Therapy"[Mesh]',
  '#5 exercis*[tiab] OR "physical activity"[tiab] OR training[tiab]',
  '#6 #4 OR #5',
  '#7 randomized controlled trial[pt] OR randomized[tiab] OR randomised[tiab] OR placebo[tiab] OR trial[tiab]',
  '#8 #3 AND #6 AND #7'
];

/** Return a copy of `lines` with `fn` applied to the line at `index`. */
function withLine(lines, index, fn) {
  const copy = lines.slice();
  const changed = fn(copy[index]);
  if (changed === copy[index]) throw new Error('Example edit had no effect on line ' + (index + 1));
  copy[index] = changed;
  return copy;
}

/** A long Ovid MEDLINE-style baseline (line 5 is deliberately long). */
const BASE_OVID = [
  '1 exp Diabetes Mellitus, Type 2/',
  '2 (type 2 diabet* or type II diabet* or T2DM or NIDDM or non-insulin dependent diabet* or adult onset diabet* or maturity onset diabet*).ti,ab.',
  '3 1 or 2',
  '4 exp Exercise/ or exp Exercise Therapy/',
  '5 (exercis* or (physical* adj3 (activit* or fitness or training)) or (aerobic* adj2 (exercis* or training or activit*)) or (resistance adj2 train*) or (strength* adj2 train*) or walking or jogging or running or cycling or swimming or yoga or "tai chi" or pilates or "high intensity interval training" or HIIT or sport*).ti,ab,kf.',
  '6 4 or 5',
  '7 randomized controlled trial.pt. or (randomi?ed or placebo or trial or randomly).ti,ab.',
  '8 3 and 6 and 7'
];

/** Example pairs, one per scenario the tool is designed to handle. */
const EXAMPLES = [
  {
    id: 'unchanged',
    title: '1. Completely unchanged strategy',
    original: BASE_PUBMED.join('\n'),
    revised: BASE_PUBMED.join('\n')
  },
  {
    id: 'synonym',
    title: '2. One added synonym',
    original: BASE_PUBMED.join('\n'),
    revised: withLine(BASE_PUBMED, 1, (l) => l.replace('OR "non-insulin', 'OR "adult-onset diabetes"[tiab] OR "non-insulin')).join('\n')
  },
  {
    id: 'deleted-line',
    title: '3. One deleted search line',
    original: BASE_PUBMED.concat(['#9 #8 AND english[la]']).join('\n'),
    revised: BASE_PUBMED.join('\n')
  },
  {
    id: 'boolean',
    title: '4. Modified Boolean operators',
    original: BASE_PUBMED.join('\n'),
    revised: withLine(withLine(BASE_PUBMED, 2, (l) => l.replace(' OR ', ' AND ')), 4,
      (l) => l.replace('OR training', 'AND training')).join('\n')
  },
  {
    id: 'field-tags',
    title: '5. Modified field tags',
    original: BASE_PUBMED.join('\n'),
    revised: withLine(withLine(withLine(BASE_PUBMED, 1, (l) => l.replace('"type 2 diabetes"[tiab]', '"type 2 diabetes"[ti]')), 0,
      (l) => l.replace('[Mesh]', '[Mesh:NoExp]')), 6, (l) => l.replace('trial[tiab]', 'trial[tw]')).join('\n')
  },
  {
    id: 'long-line',
    title: '6. Changes inside a long search string (Ovid)',
    original: BASE_OVID.join('\n'),
    revised: withLine(BASE_OVID, 4, (l) => l
      .replace('physical* adj3', 'physical* adj2')
      .replace('(resistance adj2 train*)', '(resistance adj2 train)')
      .replace(' or sport*).ti,ab,kf.', ').ti,ab.')).join('\n')
  },
  {
    id: 'whitespace',
    title: '7. Different whitespace and line endings',
    original: BASE_PUBMED.join('\n'),
    revised: [
      '  #1 "Diabetes Mellitus, Type 2"[Mesh]   ',
      '#2 "type 2 diabetes"[tiab]  OR "type II diabetes"[tiab] OR T2DM[tiab]\tOR "non-insulin dependent diabetes"[tiab]',
      '#3  #1 OR #2',
      '#4 "Exercise"[Mesh] OR "Exercise Therapy"[Mesh]  ',
      '#5 exercis*[tiab] OR "physical activity"[tiab] OR training[tiab]',
      '#6 #4 OR #5',
      '#7 randomized controlled trial[pt] OR randomized[tiab] OR randomised[tiab] OR placebo[tiab] OR trial[tiab]',
      '#8 #3 AND #6 AND #7'
    ].join('\r\n') + '\r\n'
  }
];

/* ========================================================================
 * Exports for Node-based tests
 * ====================================================================== */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DEFAULT_OPTIONS, EXAMPLES, BASE_PUBMED, BASE_OVID,
    splitLines, normaliseForComparison, prepareLines, detectLineEndings,
    diffSequences, tokenizeLine, diffLinePair, pairChangedLines, compareStrategies,
    formatResultAsText, formatResultAsHtml, describeOptions, scanParentheses, splitSegmentsByMarks, plainSegments, leadingShift, describeParenIssue
  };
}

/* ========================================================================
 * 8. USER INTERFACE (browser only)
 * ====================================================================== */

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', initApp);
}

function initApp() {
  const $ = (id) => document.getElementById(id);

  const sides = {
    original: { textarea: $('original-input'), file: $('original-file'), count: $('original-count'), fileNote: $('original-file-note'), raw: null },
    revised: { textarea: $('revised-input'), file: $('revised-file'), count: $('revised-count'), fileNote: $('revised-file-note'), raw: null }
  };
  const settingInputs = {
    modeRadios: Array.from(document.querySelectorAll('input[name="mode"]')),
    trimWhitespace: $('opt-trim'),
    collapseSpaces: $('opt-collapse'),
    ignoreLineEndings: $('opt-endings'),
    ignoreBlankLines: $('opt-blank'),
    ignoreLineLabels: $('opt-labels'),
    checkParentheses: $('opt-parens'),
    parenScopeRadios: Array.from(document.querySelectorAll('input[name="paren-scope"]'))
  };
  const els = {
    message: $('message'),
    compare: $('compare-btn'),
    reset: $('reset-btn'),
    exampleSelect: $('example-select'),
    loadExample: $('load-example'),
    results: $('results'),
    notices: $('result-notices'),
    paren: $('paren-report'),
    stats: $('stats'),
    hideUnchanged: $('hide-unchanged'),
    output: $('diff-output'),
    copy: $('copy-btn'),
    downloadTxt: $('download-txt'),
    downloadHtml: $('download-html'),
    exportStatus: $('export-status')
  };

  let lastResult = null;

  /* ---------- helpers ---------- */

  /**
   * Text to compare for one side. Text read from an uploaded file (or a loaded example) keeps
   * its original line endings; a textarea would silently convert them to LF.
   */
  function getSideText(side) {
    const s = sides[side];
    return s.raw !== null ? s.raw : s.textarea.value;
  }

  function readOptions() {
    const checked = settingInputs.modeRadios.find((r) => r.checked);
    return {
      mode: checked ? checked.value : DEFAULT_OPTIONS.mode,
      trimWhitespace: settingInputs.trimWhitespace.checked,
      collapseSpaces: settingInputs.collapseSpaces.checked,
      ignoreLineEndings: settingInputs.ignoreLineEndings.checked,
      ignoreBlankLines: settingInputs.ignoreBlankLines.checked,
      ignoreLineLabels: settingInputs.ignoreLineLabels.checked,
      checkParentheses: settingInputs.checkParentheses.checked,
      parenScope: (settingInputs.parenScopeRadios.find((r) => r.checked) || { value: 'line' }).value
    };
  }

  function applyOptions(options) {
    settingInputs.modeRadios.forEach((r) => { r.checked = r.value === options.mode; });
    ['trimWhitespace', 'collapseSpaces', 'ignoreLineEndings', 'ignoreBlankLines', 'ignoreLineLabels', 'checkParentheses']
      .forEach((key) => { settingInputs[key].checked = options[key]; });
    settingInputs.parenScopeRadios.forEach((r) => { r.checked = r.value === options.parenScope; });
    syncParenControls();
  }

  /** The scope choice only applies while the parenthesis check is ticked. */
  function syncParenControls() {
    settingInputs.parenScopeRadios.forEach((r) => { r.disabled = !settingInputs.checkParentheses.checked; });
  }

  function updateLineCount(side) {
    const text = getSideText(side);
    const n = text.trim() === '' ? 0 : splitLines(text, true).length;
    sides[side].count.textContent = n + (n === 1 ? ' line' : ' lines');
  }

  function showMessage(text, level) {
    els.message.textContent = text;
    els.message.className = 'message message-' + level;
    els.message.hidden = false;
  }

  function clearMessage() {
    els.message.hidden = true;
    els.message.textContent = '';
  }

  function setSideText(side, text, keepRaw) {
    const s = sides[side];
    s.textarea.value = text;
    s.raw = keepRaw ? text : null;
    updateLineCount(side);
  }

  /* ---------- file upload ---------- */

  function handleFile(side, file) {
    const s = sides[side];
    clearMessage();
    if (!file) return;
    const looksLikeText = /\.(txt|text)$/i.test(file.name) || file.type === 'text/plain';
    if (!looksLikeText) {
      showMessage('"' + file.name + '" was not loaded: only plain-text files (.txt) are supported. Save your strategy as a .txt file, or paste it into the box.', 'error');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      showMessage('"' + file.name + '" is larger than ' + (MAX_FILE_BYTES / 1024 / 1024) + ' MB and was not loaded.', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => showMessage('"' + file.name + '" could not be read.', 'error');
    reader.onload = () => {
      let text = String(reader.result);
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);   // strip byte-order mark
      const replacementChars = (text.match(/\uFFFD/g) || []).length;
      if (text.indexOf('\u0000') !== -1 || replacementChars > Math.max(5, text.length * 0.01)) {
        showMessage('"' + file.name + '" does not look like a plain-text file (it contains binary data or is not UTF-8 text) and was not loaded.', 'error');
        return;
      }
      setSideText(side, text, true);
      s.fileNote.textContent = 'Loaded: ' + file.name;
      if (lastResult) runComparison(false);
    };
    reader.readAsText(file, 'UTF-8');
  }

  /* ---------- comparison ---------- */

  /**
   * Run the comparison. Only an explicit click (Compare / Load example) scrolls to the results;
   * automatic re-runs after a setting changes leave the page where it is, so the settings stay in reach.
   */
  function runComparison(scrollToResults) {
    clearMessage();
    els.compare.disabled = true;
    els.compare.textContent = 'Comparing\u2026';
    // Yield to the browser so the button state is painted before heavy work starts.
    setTimeout(() => {
      try {
        const result = compareStrategies(getSideText('original'), getSideText('revised'), readOptions());
        if (result.error) {
          showMessage(result.error, 'error');
          lastResult = null;
          els.results.hidden = true;
        } else {
          lastResult = result;
          renderResult(result);
          els.results.hidden = false;
        }
      } catch (err) {
        lastResult = null;
        els.results.hidden = true;
        showMessage('The comparison failed unexpectedly: ' + err.message, 'error');
      } finally {
        els.compare.disabled = false;
        els.compare.textContent = 'Compare strategies';
        setExportEnabled(lastResult !== null);
      }
      if (lastResult && scrollToResults) els.results.scrollIntoView({ block: 'start' });
    }, 20);
  }

  function setExportEnabled(enabled) {
    [els.copy, els.downloadTxt, els.downloadHtml].forEach((b) => { b.disabled = !enabled; });
  }

  /* ---------- rendering ---------- */

  function renderResult(result) {
    // Notices
    els.notices.textContent = '';
    result.notices.forEach((n) => {
      const p = document.createElement('p');
      p.className = 'message message-' + n.level;
      p.textContent = n.text;
      els.notices.appendChild(p);
    });

    // Statistics
    const s = result.stats;
    const tiles = [
      ['Original lines', s.originalLines, ''],
      ['Revised lines', s.revisedLines, ''],
      ['Added lines', s.added, 'add'],
      ['Deleted lines', s.deleted, 'del'],
      ['Unchanged lines', s.unchanged, '']
    ];
    els.stats.textContent = '';
    tiles.forEach(([label, value, cls]) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = String(value);
      const box = document.createElement('div');
      box.className = 'stat' + (cls ? ' stat-' + cls : '');
      box.appendChild(dt);
      box.appendChild(dd);
      els.stats.appendChild(box);
    });
    if (result.options.mode === 'word') {
      els.stats.setAttribute('data-note',
        s.modifiedPairs + ' of the added/deleted lines were matched as modified lines.');
    } else {
      els.stats.removeAttribute('data-note');
    }

    // Diff table
    const tbody = document.createElement('tbody');
    result.rows.forEach((row) => {
      if (row.kind === 'eq') {
        const tr = makeRow('eq', row.a.num, row.b.num, '', 'unchanged');
        appendSegments(tr.lastChild, plainSegments(row.a.text), row.a.marks, 0);
        if (row.formattingDiffers) {
          tr.lastChild.appendChild(makeBadge('formatting differs (ignored)', 'Revised line: ' + visibleText(row.b.text)));
        }
        tbody.appendChild(tr);
      } else if (row.kind === 'del') {
        const tr = makeRow('del', row.a.num, undefined, '\u2212', 'deleted');
        appendSegments(tr.lastChild, plainSegments(row.a.text), row.a.marks, 0);
        appendParenBadge(tr.lastChild, row.a.marks);
        tbody.appendChild(tr);
      } else if (row.kind === 'add') {
        const tr = makeRow('add', undefined, row.b.num, '+', 'added');
        appendSegments(tr.lastChild, plainSegments(row.b.text), row.b.marks, 0);
        appendParenBadge(tr.lastChild, row.b.marks);
        tbody.appendChild(tr);
      } else {
        const trOld = makeRow('del mod', row.a.num, undefined, '\u2212', 'deleted (modified line, original)');
        appendSegments(trOld.lastChild, row.oldSegs, row.a.marks, leadingShift(row.a, result.options));
        appendParenBadge(trOld.lastChild, row.a.marks);
        const trNew = makeRow('add mod', undefined, row.b.num, '+', 'added (modified line, revised)');
        appendSegments(trNew.lastChild, row.newSegs, row.b.marks, leadingShift(row.b, result.options));
        appendParenBadge(trNew.lastChild, row.b.marks);
        if (row.whitespaceOnly) trNew.lastChild.appendChild(makeBadge('whitespace only', 'The two lines differ only in spaces or tabs'));
        tbody.appendChild(trOld);
        tbody.appendChild(trNew);
      }
    });
    const table = document.createElement('table');
    table.className = 'diff';
    const caption = document.createElement('caption');
    caption.className = 'visually-hidden';
    caption.textContent = 'Line-by-line comparison. Columns: original line number, revised line number, change marker, text.';
    table.appendChild(caption);
    table.appendChild(tbody);
    els.output.textContent = '';
    els.output.appendChild(table);
    els.output.classList.toggle('hide-unchanged', els.hideUnchanged.checked);
    renderParenReport(result);
  }

  function makeRow(kindClasses, numA, numB, marker, label) {
    const tr = document.createElement('tr');
    kindClasses.split(' ').forEach((c) => tr.classList.add('row-' + c));
    const tdA = document.createElement('td');
    tdA.className = 'ln';
    tdA.textContent = numA === undefined ? '' : String(numA);
    const tdB = document.createElement('td');
    tdB.className = 'ln';
    tdB.textContent = numB === undefined ? '' : String(numB);
    const tdM = document.createElement('td');
    tdM.className = 'mk';
    tdM.textContent = marker;
    tdM.setAttribute('aria-label', label);
    const tdT = document.createElement('td');
    tdT.className = 'tx';
    tr.append(tdA, tdB, tdM, tdT);
    return tr;
  }

  function makeBadge(text, title) {
    const span = document.createElement('span');
    span.className = 'badge';
    span.textContent = text;
    span.title = title;
    return span;
  }

  /**
   * Render segments. Colour is never the only cue: deletions are struck through, additions bold,
   * and unmatched parentheses get a box, bold type and a wavy underline.
   * `marks` / `shift` place parenthesis-check marks (see splitSegmentsByMarks).
   */
  function appendSegments(parent, segments, marks, shift) {
    splitSegmentsByMarks(segments, marks, shift || 0).forEach((seg) => {
      let container = parent;
      if (seg.type !== 'eq') {
        container = document.createElement(seg.type === 'del' ? 'del' : 'ins');
        container.className = 'seg' + (seg.ws ? ' seg-ws' : '');
        parent.appendChild(container);
      }
      seg.parts.forEach((part) => {
        const text = visibleText(part.text);
        if (part.mark) {
          const span = document.createElement('span');
          span.className = 'orphan';
          span.textContent = text;
          span.title = PAREN_MESSAGES[part.mark];
          container.appendChild(span);
        } else {
          container.appendChild(document.createTextNode(text));
        }
      });
    });
  }

  /** Warning badge at the end of a line that has parenthesis-check findings. */
  function appendParenBadge(parent, marks) {
    if (!marks || marks.length === 0) return;
    const kinds = Array.from(new Set(marks.map((m) => PAREN_SHORT[m.kind])));
    const badge = makeBadge('\u26A0 ' + kinds.join(', '), marks.map((m) => PAREN_MESSAGES[m.kind]).join('; '));
    badge.classList.add('badge-warn');
    parent.appendChild(badge);
  }

  /** List of parenthesis-check findings below the summary. */
  function renderParenReport(result) {
    els.paren.textContent = '';
    els.paren.hidden = !result.paren;
    if (!result.paren) return;
    const heading = document.createElement('h3');
    heading.textContent = 'Parenthesis check';
    els.paren.appendChild(heading);
    [['Original strategy', result.paren.original], ['Revised strategy', result.paren.revised]].forEach(([label, list]) => {
      const p = document.createElement('p');
      p.className = 'paren-label';
      p.textContent = label + ': ' + (list.length === 0 ? 'no issues found' : list.length + ' issue' + (list.length === 1 ? '' : 's'));
      els.paren.appendChild(p);
      if (list.length > 0) {
        const ul = document.createElement('ul');
        list.forEach((issue) => {
          const li = document.createElement('li');
          li.textContent = describeParenIssue(issue);
          ul.appendChild(li);
        });
        els.paren.appendChild(ul);
      }
    });
  }

  /* ---------- export ---------- */

  function timestampForFilename() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function announceExport(text) {
    els.exportStatus.textContent = text;
  }

  function copyResult() {
    if (!lastResult) return;
    const text = formatResultAsText(lastResult);
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      announceExport(ok ? 'Results copied to the clipboard.' : 'Copying was blocked by the browser. Use "Download TXT" instead.');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text)
        .then(() => announceExport('Results copied to the clipboard.'))
        .catch(fallback);
    } else {
      fallback();
    }
  }

  /* ---------- event wiring ---------- */

  ['original', 'revised'].forEach((side) => {
    const s = sides[side];
    s.textarea.addEventListener('input', () => {
      s.raw = null;               // typed or pasted text replaces any uploaded raw text
      s.fileNote.textContent = '';
      updateLineCount(side);
    });
    s.file.addEventListener('change', () => {
      handleFile(side, s.file.files[0]);
      s.file.value = '';          // allow re-selecting the same file
    });
  });

  els.compare.addEventListener('click', () => runComparison(true));

  Object.keys(settingInputs).forEach((key) => {
    const target = settingInputs[key];
    const list = Array.isArray(target) ? target : [target];
    list.forEach((input) => input.addEventListener('change', () => { syncParenControls(); if (lastResult) runComparison(false); }));
  });

  els.hideUnchanged.addEventListener('change', () => {
    els.output.classList.toggle('hide-unchanged', els.hideUnchanged.checked);
  });

  EXAMPLES.forEach((ex, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = ex.title;
    els.exampleSelect.appendChild(option);
  });
  els.loadExample.addEventListener('click', () => {
    const ex = els.exampleSelect.value === '' ? null : EXAMPLES[Number(els.exampleSelect.value)];
    if (!ex) {
      showMessage('Choose an example from the list first.', 'warning');
      return;
    }
    // Raw text is kept so the example with CRLF line endings really exercises that case.
    setSideText('original', ex.original, true);
    setSideText('revised', ex.revised, true);
    sides.original.fileNote.textContent = 'Example loaded';
    sides.revised.fileNote.textContent = 'Example loaded';
    runComparison(true);
  });

  els.copy.addEventListener('click', copyResult);
  els.downloadTxt.addEventListener('click', () => {
    if (!lastResult) return;
    downloadFile('search-strategy-diff-' + timestampForFilename() + '.txt', formatResultAsText(lastResult), 'text/plain');
    announceExport('Text file downloaded.');
  });
  els.downloadHtml.addEventListener('click', () => {
    if (!lastResult) return;
    downloadFile('search-strategy-diff-' + timestampForFilename() + '.html', formatResultAsHtml(lastResult), 'text/html');
    announceExport('HTML report downloaded.');
  });

  els.reset.addEventListener('click', () => {
    ['original', 'revised'].forEach((side) => {
      setSideText(side, '', false);
      sides[side].fileNote.textContent = '';
    });
    applyOptions(DEFAULT_OPTIONS);
    els.hideUnchanged.checked = false;
    els.exampleSelect.value = '';
    lastResult = null;
    els.results.hidden = true;
    els.output.textContent = '';
    els.notices.textContent = '';
    els.paren.textContent = '';
    els.paren.hidden = true;
    els.stats.textContent = '';
    announceExport('');
    clearMessage();
    setExportEnabled(false);
    sides.original.textarea.focus();
  });

  // Light/dark theme toggle (the saved choice is applied by a small script in <head>).
  const SUN = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>';
  const MOON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const currentTheme = () => document.documentElement.dataset.theme || (darkQuery.matches ? 'dark' : 'light');
  function paintThemeButton() {
    const dark = currentTheme() === 'dark';
    $('themeBtn').innerHTML = dark ? SUN : MOON;
    $('themeBtn').title = dark ? 'Switch to light theme' : 'Switch to dark theme';
    $('themeBtn').setAttribute('aria-label', $('themeBtn').title);
  }
  $('themeBtn').addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('search-strategy-diff-theme', next); } catch (e) { /* storage unavailable: choice lasts for this visit */ }
    paintThemeButton();
  });
  darkQuery.addEventListener('change', paintThemeButton);
  paintThemeButton();

  // Initial state
  applyOptions(DEFAULT_OPTIONS);
  setExportEnabled(false);
  updateLineCount('original');
  updateLineCount('revised');
}
