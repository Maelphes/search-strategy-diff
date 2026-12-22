# Search Strategy Diff

A small, static web tool for information specialists: paste two versions of a bibliographic database search strategy (PubMed, Ovid MEDLINE, Embase, CINAHL, …) and see exactly what changed.

* Pure HTML, CSS and vanilla JavaScript — no framework, no build step, no backend.
* Look and feel follow the sibling tools (UID Swap, Similar PMIDs): system fonts, card layout, light/dark theme with a toggle.
* No third-party requests at all: system font stacks only, no CDN, no web fonts, no analytics.
* Everything runs locally in the browser. Nothing is uploaded; the only thing saved in the browser is your light/dark theme choice (localStorage).
* It is a **comparison** tool, not a validator: search syntax is never interpreted, corrected or rewritten.

## Run it

Open `index.html` in a modern browser (double-click it). No server is needed.

## Deploy on GitHub Pages

1. Create a repository and push these files (`index.html`, `style.css`, `script.js`, `README.md`, `THIRD_PARTY_NOTICES.md`, `logo/`, `examples/`, `tests/`) to the `main` branch.
2. In the repository go to **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**, select `main` and `/ (root)`, and save.
4. After a minute the site is live at `https://<user>.github.io/<repository>/`.

## Features

* **Two modes**
  * *Line-by-line*: lines are unchanged, added (blue, `+`) or deleted (orange, `−`).
  * *Word-level*: deleted/added lines that are similar are paired as a *modified line*; the changed terms, operators, brackets, truncation symbols and field tags are highlighted inside them (deletions struck through, additions bold, so colour is never the only cue; the blue/orange palette is colour-vision-deficiency safe).
* **Ignore formatting (optional)**: leading/trailing spaces, repeated spaces/tabs, CRLF vs LF, blank lines, and leading line numbers (`5`, `5.`, `#5`). Defaults: first three on. Operators, punctuation, parentheses, quotes, truncation and field tags are always compared exactly; comparison is case-sensitive. Lines that differ only in ignored formatting are marked with a badge.
* **Parenthesis check (optional, off by default)**: underlines unmatched `(` and `)` and unbalanced `"` in the results and lists them (also in the TXT/HTML exports). Text inside "quotation marks" is skipped. Scope: each line on its own (default; suits Ovid, PubMed, Web of Science) or the whole strategy (parentheses may span lines). Findings on added or modified lines are labelled as such. It reports only; nothing is changed or corrected, and it does not count as a difference. Only straight `"` quotes are recognised, and an unbalanced quote hides the rest of its line from the check (this is reported).
* **Statistics**: lines in each version, added, deleted, unchanged.
* **Export**: copy as text, download TXT, download a colour-coded standalone HTML report.
* **Original numbering**: the two left columns show the line number in the original and the revised text.
* **Examples**: seven built-in scenarios (see the dropdown) and the same pairs as text files in `examples/` for testing uploads (`07-whitespace-revised.txt` uses CRLF line endings).
* **Errors**: empty inputs, non-text or oversized uploads (only `.txt`, max 5 MB), very large inputs (max 50,000 lines per strategy), and identical strategies all produce an explanatory message.

## How the comparison works

1. Text is split into lines and normalised **only** as far as the chosen ignore-settings allow.
2. Lines are compared with the Myers diff algorithm.
3. In word-level mode each block of changed lines is aligned by word overlap (threshold 40 %) to find modified pairs; order is preserved.
4. Paired lines are tokenised for search syntax (rules below) and diffed token by token, so a change of `AND`→`OR`, `(`, `"`, `*` or a field tag always appears as a highlighted change. Equivalent diffs are positioned so a new term reads as ` OR "new term"[tiab]`.
5. Lines are paired as "modified" when they share enough words (Jaccard ≥ 0.4) or are nearly identical character by character (bigram Dice ≥ 0.6), so short lines such as `x[tiab]` → `x tiab` still get inline marking.

### How tags and other syntax are recognised

Tags are recognised by **shape (rules), not from a list**, so tags the tool has never seen are handled too, and nothing is checked against any database's vocabulary. The rules are applied left to right, in this priority order (see `TOKEN_RE` in `script.js`):

| # | Rule | Examples | Typical databases |
|---|---|---|---|
| 1 | Run of spaces/tabs | | |
| 2 | Anything in square brackets, on one line | `[tiab]` `[MeSH Terms]` `[Title/Abstract]` `[tiab:~3]` | PubMed |
| 3 | Dot, 1–3 letters, optional comma-separated further groups, dot | `.ti,ab.` `.mp.` `.pt.` `.ti,ab,kf.` | Ovid |
| 4 | Colon + 1–4 letters, optional comma-separated further groups, not followed by a letter/digit | `:ti,ab,kw` `:ti` | Embase.com, Cochrane Library |
| 5 | 2–3 letters + `=` | `TS=` `TI=` `AB=` `PY=` | Web of Science |
| 6 | `#` + digits | `#12` | PubMed history, Web of Science |
| 7 | Word: letters, digits, `_`, `*`, `?`, `$`, with inner hyphens/apostrophes | `diabet*` `wom?n` `adj3` `type-2` `TI` `AB` `TITLE-ABS-KEY` | all (also EBSCOhost and Scopus codes) |
| 8 | Any other single character | `(` `)` `"` `/` `,` `:` `-` | all |

Consequences worth knowing:

* A changed tag shows as **one unit**: `[tiab]`→`[ti]`, `:ti,ab,kw`→`:ti,ab`, `TS=`→`TI=` and `.ti,ab.`→`.ti.` each appear as one struck-through and one bold token.
* EBSCOhost codes (`TI`, `AB`, `MH`, `SU` …) and Scopus codes (`TITLE-ABS-KEY`, `AUTH`, `PUBYEAR` …) have no special rule: they are already single tokens as words (rule 7), and the parentheses after them are separate tokens.
* Tag recognition is purely visual. The tool does not know that `[tiab]` is a tag, so `x[tiab]` and `x [tiab]` are simply different text (spacing differs), and a glued edit such as `diabetes[tiab]`→`diabetestiab` shows the whole new word as replaced.
* Matching is case-sensitive in the comparison, but tags in capitals (`.TI,AB.`, `ti`/`TI`) are recognised the same way.
* The rules only decide how a changed line is cut into highlighted pieces. Every character is always compared, so no rule can hide a difference.
* To support another style, add an alternative to `TOKEN_RE` (before rule 7) and a test in `tests/run-tests.js`.

Known limits: a moved line appears as a deletion plus an addition; inserting a line in a numbered strategy renumbers later lines and references (`#3 AND #4`) which then show as changes (the "ignore leading line numbers" option only helps with the label itself).

## Security

* No third-party scripts, libraries or fonts, and no network code at all: the page never sends anything anywhere.
* A Content Security Policy (a `<meta>` tag in `index.html`) makes the browser enforce this: the page may load only its own `script.js` and `style.css`, may not connect to any server, and may not run any inline script except the small theme snippet, which is allowed by its hash. **If you edit that snippet, update the hash** in the policy (compute it with `openssl dgst -sha256 -binary | openssl base64` over the text between the script tags).
* The text you enter is shown as plain text, never as HTML.
* Protect your GitHub account with two-factor authentication if you host your own copy.

## Tests

```
node tests/run-tests.js
```

Covers the required scenarios (unchanged, added synonym, deleted line, Boolean change, field-tag change, long-line change, whitespace/line endings), a check that syntax changes are never concealed, reconstruction fuzz tests, large inputs and exports. Without Node: `pip install quickjs && python3 tests/quickjs-harness.py`.
`python3 tests/generate-examples.py` regenerates `examples/*.txt` from `script.js`.

## Code layout

* `logo/` — the chosen logo as SVG, in inverse (`logo-b5-inverse.svg`, light theme and favicon) and white-on-black (`logo-b5-white-on-black.svg`, dark theme) versions; the page embeds them inline.
* `index.html` — structure; `style.css` — styling.
* `script.js` — sections 1–7 are DOM-free (options, line preparation, diff engine, word-level, `compareStrategies()`, exports, examples); section 8 is the UI. To add a setting: add it to `DEFAULT_OPTIONS`, apply it in `normaliseForComparison`/`tokenizeLine`, add a checkbox in `index.html` and wire it in `readOptions`/`applyOptions`.
