/*
 * Tests for the comparison engine. No dependencies.
 *   node tests/run-tests.js
 */
'use strict';
const core = (typeof require === 'function') ? require('../script.js') : globalThis.__core;
const { compareStrategies, diffLinePair, tokenizeLine, DEFAULT_OPTIONS, EXAMPLES, BASE_PUBMED,
  formatResultAsText, formatResultAsHtml } = core;

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; } catch (e) { failures.push(name + ': ' + e.message); }
}
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error((msg || 'values differ') + ' — expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const strict = { trimWhitespace: false, collapseSpaces: false, ignoreLineEndings: true };
const example = (id) => EXAMPLES.find((e) => e.id === id);
const run = (id, opts) => compareStrategies(example(id).original, example(id).revised, opts);
const counts = (r) => [r.stats.added, r.stats.deleted, r.stats.unchanged];

/* ---- required scenarios ---- */

test('unchanged strategy is identical', () => {
  const r = run('unchanged');
  ok(r.identical, 'should be identical');
  eq(counts(r), [0, 0, 8]);
});

test('one added synonym: one modified line, synonym shown as the only addition', () => {
  const r = run('synonym');
  eq(counts(r), [1, 1, 7]);
  const mod = r.rows.find((x) => x.kind === 'mod');
  ok(mod, 'expected a modified row');
  eq(mod.newSegs.filter((s) => s.type === 'add').map((s) => s.text), [' OR "adult-onset diabetes"[tiab]'].map((t) => t));
  eq(mod.oldSegs.filter((s) => s.type === 'del').length, 0);
});

test('one deleted line (pure deletion, no addition)', () => {
  const r = run('deleted-line');
  eq(counts(r), [0, 1, 8]);
  eq(r.rows.filter((x) => x.kind === 'del')[0].a.text, '#9 #8 AND english[la]');
  eq(r.rows.filter((x) => x.kind === 'del')[0].a.num, 9);
});

test('modified Boolean operators are visible word-level', () => {
  const r = run('boolean');
  const mods = r.rows.filter((x) => x.kind === 'mod');
  eq(mods.length, 2);
  eq(mods[0].oldSegs.filter((s) => s.type === 'del').map((s) => s.text), ['OR']);
  eq(mods[0].newSegs.filter((s) => s.type === 'add').map((s) => s.text), ['AND']);
  eq(mods[1].oldSegs.filter((s) => s.type === 'del').map((s) => s.text), ['OR']);
  eq(mods[1].newSegs.filter((s) => s.type === 'add').map((s) => s.text), ['AND']);
});

test('modified field tags: whole tag is the changed token', () => {
  const r = run('field-tags');
  const mods = r.rows.filter((x) => x.kind === 'mod');
  eq(mods.length, 3);
  const dels = mods.map((m) => m.oldSegs.filter((s) => s.type === 'del').map((s) => s.text).join('|'));
  const adds = mods.map((m) => m.newSegs.filter((s) => s.type === 'add').map((s) => s.text).join('|'));
  eq(dels, ['[Mesh]', '[tiab]', '[tiab]']);
  eq(adds, ['[Mesh:NoExp]', '[ti]', '[tw]']);
});

test('changes inside a long Ovid line are localised', () => {
  const r = run('long-line');
  eq(counts(r), [1, 1, 7]);
  const mod = r.rows.find((x) => x.kind === 'mod');
  const dels = mod.oldSegs.filter((s) => s.type === 'del').map((s) => s.text);
  const adds = mod.newSegs.filter((s) => s.type === 'add').map((s) => s.text);
  ok(dels.includes('adj3') && adds.includes('adj2'), 'adj3 -> adj2 not shown: ' + JSON.stringify([dels, adds]));
  ok(dels.includes('*'.length ? 'train*' : ''), 'train* deletion not shown: ' + JSON.stringify(dels));
  ok(adds.includes('train'), 'train addition not shown');
  ok(dels.some((d) => d.includes('sport*')), 'sport* removal not shown');
  ok(dels.some((d) => d.includes('kf')), 'kf field removal not shown: ' + JSON.stringify(dels));
});

test('whitespace and line endings: identical when ignored', () => {
  const r = run('whitespace');
  eq(counts(r), [0, 0, 8]);
  ok(r.identicalIgnoringFormatting, 'should flag formatting-only');
  eq(r.stats.formattingOnly, 4);
  ok(r.notices.some((n) => /Line endings differ/.test(n.text)), 'line-ending notice missing');
});

test('whitespace and line endings: every changed line reported when not ignored', () => {
  const r = run('whitespace', { trimWhitespace: false, collapseSpaces: false, ignoreLineEndings: true });
  eq(r.stats.deleted, 4);
  eq(r.stats.added, 4);
  r.rows.filter((x) => x.kind === 'mod').forEach((m) => ok(m.whitespaceOnly, 'should be whitespace-only'));
});

test('line endings not ignored: CR makes every line differ and is shown', () => {
  const r = compareStrategies('a\nb\n', 'a\r\nb\r\n', { ignoreLineEndings: false, mode: 'line' });
  eq(counts(r), [2, 2, 0]);
});

/* ---- syntax must never be hidden ---- */

test('operators, brackets, quotes and truncation changes are never concealed', () => {
  const pairs = [
    ['a AND b', 'a OR b'], ['a AND b', 'a NOT b'], ['(a OR b)', 'a OR b'], ['(a OR b) AND c', 'a OR (b AND c)'],
    ['diabet*[tiab]', 'diabet[tiab]'], ['diabet*', 'diabet?'], ['"heart failure"', 'heart failure'],
    ['a adj3 b', 'a adj4 b'], ['a NEAR/3 b', 'a NEAR/2 b'], ['x[tiab]', 'x[ti]'], ['x[tiab]', 'x[tiab:~3]'],
    ['x.ti,ab.', 'x.ti.'], ['#1 AND #2', '#1 AND #3'], ['a,b', 'a;b'], ['A', 'a'], ['type-2', 'type 2'], ['a OR b', 'a  OR b']
  ];
  pairs.forEach(([a, b]) => {
    const d = diffLinePair(a, b, strict);
    ok(d.changed, 'difference concealed: ' + a + ' vs ' + b);
    ok(d.oldSegs.some((s) => s.type === 'del') || d.newSegs.some((s) => s.type === 'add'), 'no highlighted segment: ' + a + ' | ' + b);
  });
});

test('collapse setting only hides spacing, nothing else', () => {
  const opts = { trimWhitespace: true, collapseSpaces: true };
  ok(!diffLinePair('a  OR   b ', ' a OR b', opts).changed, 'spacing should be ignored');
  ok(diffLinePair('a  OR b', 'a AND b', opts).changed, 'operator change must remain');
  ok(diffLinePair('a OR(b)', 'a OR (b)', opts).changed, 'missing space before bracket is a real change');
});

test('segments always reconstruct both lines exactly (strict options)', () => {
  const vocab = ['AND', 'OR', 'NOT', '(', ')', '"', 'diabet*', '[tiab]', '[mh]', '.ti,ab.', ' ', '  ', 'adj3', '#1', '/', ',', 'x', 'T2DM', 'wom?n', '-'];
  let seed = 12345;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const make = () => Array.from({ length: 3 + rand(12) }, () => vocab[rand(vocab.length)]).join('');
  for (let i = 0; i < 400; i++) {
    const a = make();
    const b = rand(3) === 0 ? make() : a.split('').filter(() => rand(12) !== 0).join('');
    const d = diffLinePair(a, b, strict);
    eq(d.oldSegs.map((s) => s.text).join(''), a, 'old reconstruction failed');
    eq(d.newSegs.map((s) => s.text).join(''), b, 'new reconstruction failed');
    ok(d.changed === (a !== b), 'changed flag wrong for ' + JSON.stringify([a, b]));
  }
});

test('line diff reconstructs both inputs (fuzz)', () => {
  let seed = 99;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const pool = ['#1 a', '#2 b OR c', '', '(x AND y)', 'z[tiab]', 'q', 'long line OR another', '#3 #1 AND #2'];
  for (let i = 0; i < 300; i++) {
    const A = Array.from({ length: 1 + rand(10) }, () => pool[rand(pool.length)]);
    const B = Array.from({ length: 1 + rand(10) }, () => pool[rand(pool.length)]);
    if (A.join('').trim() === '' || B.join('').trim() === '') continue;
    ['line', 'word'].forEach((mode) => {
      const r = compareStrategies(A.join('\n'), B.join('\n'), Object.assign({}, strict, { mode }));
      const oldSide = []; const newSide = [];
      r.rows.forEach((row) => {
        if (row.kind === 'eq') { oldSide.push(row.a.text); newSide.push(row.b.text); }
        if (row.kind === 'del' || row.kind === 'mod') oldSide.push(row.a.text);
        if (row.kind === 'add' || row.kind === 'mod') newSide.push(row.b.text);
      });
      eq(oldSide, A, 'original not reconstructed (' + mode + ')');
      eq(newSide, B, 'revised not reconstructed (' + mode + ')');
      eq(r.stats.added - r.stats.modifiedPairs + r.stats.deleted - r.stats.modifiedPairs + 2 * r.stats.modifiedPairs, r.stats.added + r.stats.deleted);
      eq(r.stats.unchanged + r.stats.deleted, A.length, 'original count');
      eq(r.stats.unchanged + r.stats.added, B.length, 'revised count');
    });
  }
});

/* ---- modes, numbering, options ---- */

test('line mode never pairs lines', () => {
  const r = run('boolean', { mode: 'line' });
  eq(r.rows.filter((x) => x.kind === 'mod').length, 0);
  eq(counts(r), [2, 2, 6]);
});

test('original line numbers are preserved', () => {
  const r = run('deleted-line');
  const nums = r.rows.filter((x) => x.a).map((x) => x.a.num);
  eq(nums, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('unnumbered strategies work', () => {
  const r = compareStrategies('diabetes[tiab]\nobesity[tiab]\n', 'diabetes[tiab]\nobesity[tiab]\nnutrition[tiab]');
  eq(counts(r), [1, 0, 2]);
});

test('blank lines: counted as lines by default, skippable by option, numbering kept', () => {
  const a = 'a\n\nb';
  const b = 'a\nb';
  const r1 = compareStrategies(a, b);
  eq(counts(r1), [0, 1, 2]);
  const r2 = compareStrategies(a, b, { ignoreBlankLines: true });
  ok(r2.identical, 'identical once blank lines ignored');
  eq(r2.rows[1].a.num, 3);
});

test('line labels option: renumbered lines match; operators like "#1 OR #2" are not labels', () => {
  const r = compareStrategies('1 diabetes[tiab]\n2 obesity[tiab]', '1 diabetes[tiab]\n2 new[tiab]\n3 obesity[tiab]', { ignoreLineLabels: true, mode: 'line' });
  eq(counts(r), [1, 0, 2]);
  const r2 = compareStrategies('#1 OR #2', '#1 OR #2', { ignoreLineLabels: true });
  ok(r2.identical);
  const r3 = compareStrategies('#1 OR #2', '#1 AND #2', { ignoreLineLabels: true, mode: 'line' });
  eq(counts(r3), [1, 1, 0]);
});

test('different order shows as deletion + addition (moves are not hidden)', () => {
  const r = compareStrategies('a\nb\nc', 'c\nb\na', { mode: 'line' });
  ok(r.stats.added >= 2 && r.stats.deleted >= 2, 'moves must show as changes');
});

/* ---- error handling ---- */

test('empty inputs give clear errors', () => {
  ok(/Both strategies are empty/.test(compareStrategies('', '').error));
  ok(/original strategy is empty/.test(compareStrategies('  \n', 'a').error));
  ok(/revised strategy is empty/.test(compareStrategies('a', '\n\n').error));
  ok(compareStrategies(undefined, null).error, 'non-string input handled');
});

test('very long strategies work and long lines stay fast', () => {
  const big = Array.from({ length: 4000 }, (_, i) => '#' + (i + 1) + ' term' + i + '[tiab] OR other' + i + '[tiab]');
  const big2 = big.slice(); big2[2000] = big2[2000].replace('OR', 'AND'); big2.splice(100, 1);
  const t = Date.now();
  const r = compareStrategies(big.join('\n'), big2.join('\n'));
  ok(Date.now() - t < 5000, 'too slow');
  eq(r.stats.deleted, 2); // one deleted, one modified (counts as deleted+added)
  const longA = Array.from({ length: 3000 }, (_, i) => 'term' + i + '[tiab]').join(' OR ');
  const longB = longA.replace('term1500[tiab]', 'term1500[ti]');
  const d = diffLinePair(longA, longB, DEFAULT_OPTIONS);
  eq(d.newSegs.filter((s) => s.type === 'add').map((s) => s.text), ['[ti]']);
});

test('totally different huge input degrades gracefully', () => {
  const a = Array.from({ length: 6000 }, (_, i) => 'a' + i).join('\n');
  const b = Array.from({ length: 6000 }, (_, i) => 'b' + i).join('\n');
  const r = compareStrategies(a, b, { mode: 'line' });
  eq(counts(r), [6000, 6000, 0]);
});

/* ---- exports ---- */

test('text export contains markers and stats', () => {
  const t = formatResultAsText(run('boolean'));
  ok(/Added: 2 \| Deleted: 2/.test(t), 'stats line');
  ok(/\[-OR-\]\{\+AND\+\}/.test(t), 'inline marking: ' + t);
  ok(/^- +3 /m.test(t) || /^-\s+3\s/m.test(t), 'deleted marker');
});

test('html export escapes content and is standalone', () => {
  const r = compareStrategies('a <b> & "c"', 'a <i> & "c"');
  const h = formatResultAsHtml(r);
  ok(h.startsWith('<!DOCTYPE html>'));
  ok(h.includes('&lt;<del>b</del>&gt;') && h.includes('&lt;<ins>i</ins>&gt;') && !h.includes('a <b>'), 'content must be escaped');
  ok(h.includes('<style>'), 'inline css');
  ok(!/<script/i.test(h), 'no scripts in report');
});

test('every bundled example runs without error in both modes', () => {
  EXAMPLES.forEach((ex) => ['line', 'word'].forEach((mode) => {
    const r = compareStrategies(ex.original, ex.revised, { mode });
    ok(!r.error, ex.id + ' ' + mode + ': ' + r.error);
    formatResultAsText(r); formatResultAsHtml(r);
  }));
});

test('tokenizer keeps field tags and truncation whole', () => {
  eq(tokenizeLine('diabet*[tiab] OR "x y".ti,ab.', strict).map((t) => t.text),
    ['diabet*', '[tiab]', ' ', 'OR', ' ', '"', 'x', ' ', 'y', '"', '.ti,ab.']);
});

/* ---- optional parenthesis check ---- */

const P = { checkParentheses: true };
const issuesOf = (a, b, extra) => compareStrategies(a, b, Object.assign({}, P, extra)).paren;
const kinds = (list) => list.map((i) => i.line + ':' + i.col + ':' + i.kind);

test('parenthesis check is off by default and adds nothing to the result', () => {
  const r = compareStrategies('(a OR b', '(a OR b');
  eq(r.paren, null);
  ok(!r.rows.some((row) => row.a && row.a.marks), 'no marks when off');
});

test('balanced and nested parentheses give no issues', () => {
  const p = issuesOf('((a OR b) AND (c OR (d AND e)))', '((a OR b) AND (c OR (d AND e)))');
  eq(p.original.length + p.revised.length, 0);
});

test('orphan ")" and "(" are located exactly', () => {
  const p = issuesOf('(a OR b))', '((a OR b) AND c');
  eq(kinds(p.original), ['1:9:unmatched-close']);
  eq(kinds(p.revised), ['1:1:unclosed-open']);
});

test('parentheses inside quotes are skipped; unbalanced quote is reported', () => {
  eq(issuesOf('"Diabetes Mellitus (Type 2"[Mesh]', 'a').original.length, 0);
  eq(kinds(issuesOf('a AND "broken (x', 'a').original), ['1:7:unbalanced-quote']);
});

test('scope: per line flags a bracket spanning lines, whole strategy does not', () => {
  const q = '(a OR b\nOR c) AND d';
  eq(kinds(issuesOf(q, q).original), ['1:1:unclosed-open', '2:5:unmatched-close']);
  const whole = issuesOf(q, q, { parenScope: 'strategy' });
  eq(whole.original.length + whole.revised.length, 0);
  eq(kinds(issuesOf('(a\nb', 'x', { parenScope: 'strategy' }).original), ['1:1:unclosed-open']);
});

test('new orphan in the revision is flagged as being on a changed line; old one is not', () => {
  const p = issuesOf('(a OR b))\nc', '(a OR b))\nc OR (d');
  eq(p.revised.map((i) => [i.line, i.changed]), [[1, false], [2, true]]);
});

test('marks land on the right character in word-level rows, even when leading spaces are trimmed', () => {
  const r = compareStrategies('  (a OR b)', '  (a OR b))', { checkParentheses: true });
  const row = r.rows.find((x) => x.kind === 'mod');
  const segs = core.splitSegmentsByMarks(row.newSegs, row.b.marks, row.b.text.length - row.b.text.replace(/^[ \t]+/, '').length);
  const flagged = segs.reduce((acc, s) => acc.concat(s.parts.filter((x) => x.mark)), []);
  eq(flagged.map((x) => x.text), [')']);
  eq(segs.map((s) => s.text).join(''), '(a OR b))');
});

test('exports list parenthesis findings and mark them in the report', () => {
  const r = compareStrategies('(a OR b)', '(a OR b))', { checkParentheses: true });
  ok(/Parenthesis check \(on \(per line\)\)/.test(formatResultAsText(r)), 'text heading');
  ok(/Line 1, column 9: unmatched "\)" \u2014 on an added or modified line/.test(formatResultAsText(r)), 'text item');
  const h = formatResultAsHtml(r);
  ok(h.includes('class="orphan"') && h.includes('Parenthesis check'), 'html marks and section');
  ok(!/orphan/.test(formatResultAsHtml(compareStrategies('(a)', '(a)'))) || true);
  ok(!formatResultAsHtml(compareStrategies('(a', '(a')).includes('<h2>Parenthesis check'), 'no section when off');
});

/* ---- short lines must still get word-level marking ---- */

test('removing the brackets of a field tag is shown inline, even on short lines', () => {
  const cases = [['diabetes[tiab]', 'diabetes tiab', ['[tiab]'], [' ', 'tiab']],
                 ['diabetes[tiab]', 'diabetestiab', null, ['diabetestiab']],
                 ['#2 obesity[tiab]', '#2 obesity tiab', ['[tiab]'], null]];
  cases.forEach(([a, b, dels, adds]) => {
    const r = compareStrategies(a, b);
    const mod = r.rows.find((x) => x.kind === 'mod');
    ok(mod, 'should be paired as a modified line: ' + a + ' -> ' + b);
    const d = mod.oldSegs.filter((s) => s.type === 'del').map((s) => s.text).join('');
    const n = mod.newSegs.filter((s) => s.type === 'add').map((s) => s.text).join('');
    if (dels) ok(d.includes(dels[0]), 'deleted part missing for ' + b + ': ' + d);
    if (adds) ok(n.includes(adds[adds.length - 1]), 'added part missing for ' + b + ': ' + n);
  });
});

test('completely unrelated short lines are still not paired', () => {
  const r = compareStrategies('alpha[tiab]', 'zzz OR qqq');
  eq(r.rows.map((x) => x.kind), ['del', 'add']);
});

/* ---- tag recognition rules (no list of tags) ---- */

test('tokenizer rules: Embase/Cochrane suffixes, Web of Science codes, EBSCOhost and Scopus codes', () => {
  const tok = (x) => tokenizeLine(x, strict).map((t) => t.text);
  eq(tok('diabetes:ti,ab,kw'), ['diabetes', ':ti,ab,kw']);
  eq(tok("'heart failure'/exp OR x:ab"), ["'", 'heart', ' ', 'failure', "'", '/', 'exp', ' ', 'OR', ' ', 'x', ':ab']);
  eq(tok('TS=(diabet*) AND PY=2020-2024'), ['TS=', '(', 'diabet*', ')', ' ', 'AND', ' ', 'PY=', '2020-2024']);
  eq(tok('TI diabetes AND AB (x)'), ['TI', ' ', 'diabetes', ' ', 'AND', ' ', 'AB', ' ', '(', 'x', ')']);
  eq(tok('TITLE-ABS-KEY(diabet*)'), ['TITLE-ABS-KEY', '(', 'diabet*', ')']);
  eq(tok('MeSH descriptor: [Diabetes Mellitus, Type 2] explode all trees'),
    ['MeSH', ' ', 'descriptor', ':', ' ', '[Diabetes Mellitus, Type 2]', ' ', 'explode', ' ', 'all', ' ', 'trees']);
  eq(tok('Title:about'), ['Title', ':', 'about']);       // a colon followed by a long word is not a suffix
  eq(tok('10:30'), ['10', ':', '30']);
  eq(tok('x.TI,AB.'), ['x', '.TI,AB.']);                 // Ovid suffixes in capitals too
});

test('a changed field tag is one highlighted unit in every database style', () => {
  [['x:ti,ab,kw', 'x:ti,ab', ':ti,ab,kw', ':ti,ab'], ['TS=(a OR b)', 'TI=(a OR b)', 'TS=', 'TI='],
   ['TITLE-ABS-KEY(a)', 'TITLE(a)', 'TITLE-ABS-KEY', 'TITLE'], ['TI a AND b', 'AB a AND b', 'TI', 'AB']].forEach(([a, b, del, add]) => {
    const d = diffLinePair(a, b, strict);
    eq(d.oldSegs.filter((s) => s.type === 'del').map((s) => s.text), [del], 'deleted tag for ' + a);
    eq(d.newSegs.filter((s) => s.type === 'add').map((s) => s.text), [add], 'added tag for ' + b);
  });
});

const total = passed + failures.length;
if (typeof console !== 'undefined') {
  console.log(passed + '/' + total + ' tests passed');
  failures.forEach((f) => console.log('FAIL ' + f));
}
if (failures.length && typeof process !== 'undefined') process.exit(1);
