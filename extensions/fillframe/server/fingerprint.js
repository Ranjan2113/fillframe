/**
 * Structural fingerprinting: "is the formatting still the same?"
 *
 * Ten different records produce ten different documents, so the outputs can
 * never be compared literally -- the text is supposed to differ. What must NOT
 * differ is the shape: the same tags, nested the same way, carrying the same
 * classes and styles and table geometry.
 *
 * So a fingerprint is the document with every scrap of text thrown away.
 *
 * Two comparisons matter, and they are different claims:
 *
 *   1. Records that resolved the SAME conditional branches must have IDENTICAL
 *      fingerprints. Any drift is a formatting bug.
 *
 *   2. EVERY record's fingerprint must be a SUBSEQUENCE of the template's.
 *      Filling is allowed to delete nodes (the losing branch of a conditional)
 *      but never to add, reorder, restyle, or re-wrap them. Subsequence is the
 *      precise formal statement of "only deletions happened".
 */

import { parse } from 'node-html-parser';

/** Attributes that identify a node rather than format it. */
const IDENTITY_ATTRS = new Set(['id', 'data-chunk-id', 'data-version-id', 'data-change-id']);

/**
 * Legacy presentational attributes SuperDocs rewrites into CSS on a round trip.
 *
 * Measured, not guessed: across ten live fills these were the ONLY attributes
 * that changed, always on `<table>`, always dropped. They are deprecated HTML
 * whose job CSS now does, so the rendered result is unchanged -- but the
 * attribute really is gone, and pretending otherwise would be dishonest.
 *
 * They are excluded only from the output-vs-TEMPLATE comparison. Outputs are
 * still compared to each other with the full attribute set, and
 * `attributeDeviations()` reports anything outside this list, so a NEW kind of
 * normalization fails the test instead of quietly joining the club.
 */
export const KNOWN_NORMALIZED_AWAY = new Set(['border', 'cellpadding', 'cellspacing']);

/** Tags that carry no formatting meaning of their own. */
const IGNORED_TAGS = new Set(['html', 'head', 'body', 'meta', 'link', 'script', 'style', 'title', '!doctype']);

/**
 * Reduce HTML to an ordered list of structural descriptors.
 * @param {string} html
 * @returns {string[]} e.g. ['p|class=MsoNormal', 'table|border=1', 'tr', 'td|colspan=2']
 */
export function fingerprint(html, { ignoreNormalized = false } = {}) {
  if (!html) return [];
  const root = parse(String(html));
  const out = [];

  const visit = (node, depth) => {
    for (const child of node.childNodes || []) {
      if (child.nodeType !== 1) continue; // text and comments carry no structure
      const tag = String(child.rawTagName || '').toLowerCase();
      if (!tag) continue;

      if (IGNORED_TAGS.has(tag)) {
        visit(child, depth);
        continue;
      }

      out.push(`${'  '.repeat(depth)}${tag}${describeAttrs(child, ignoreNormalized)}`);
      visit(child, depth + 1);
    }
  };

  visit(root, 0);
  return out;
}

/**
 * Structure alone: tags and nesting, no attributes at all.
 * This is the claim that must never bend -- nothing added, removed (beyond a
 * resolved conditional), or reordered.
 */
export function structuralFingerprint(html) {
  return fingerprint(html).map((line) => line.replace(/\|.*$/, ''));
}

function describeAttrs(el, ignoreNormalized = false) {
  const attrs = el.attributes || {};
  const parts = [];

  for (const [rawName, rawValue] of Object.entries(attrs)) {
    const name = rawName.toLowerCase();
    if (IDENTITY_ATTRS.has(name)) continue;
    if (name.startsWith('data-chunk')) continue;
    if (ignoreNormalized && KNOWN_NORMALIZED_AWAY.has(name)) continue;

    if (name === 'style') {
      const normalized = normalizeStyle(rawValue);
      if (normalized) parts.push(`style=${normalized}`);
    } else if (name === 'class') {
      const classes = String(rawValue).split(/\s+/).filter(Boolean).sort().join(' ');
      if (classes) parts.push(`class=${classes}`);
    } else {
      parts.push(`${name}=${String(rawValue).trim()}`);
    }
  }

  parts.sort();
  return parts.length ? `|${parts.join(';')}` : '';
}

/**
 * `margin:0; color:red` and `color:red;margin:0` are the same formatting.
 *
 * Whitespace *inside* a value counts too: a round trip through SuperDocs turns
 * `font-family:Georgia,serif` into `font-family:Georgia , serif`. That is the
 * same font stack rendered identically, so treating it as drift would report a
 * formatting bug that does not exist.
 */
function normalizeStyle(style) {
  return String(style)
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => {
      const idx = d.indexOf(':');
      if (idx === -1) return collapse(d);
      return `${collapse(d.slice(0, idx))}:${collapse(d.slice(idx + 1))}`;
    })
    .sort()
    .join(';');
}

/** Lowercase, collapse runs of whitespace, and tighten spacing around commas. */
function collapse(text) {
  return String(text).trim().toLowerCase().replace(/\s*,\s*/g, ',').replace(/\s+/g, ' ');
}

/**
 * Is `sub` a subsequence of `full`? (Every element of `sub` appears in `full`,
 * in the same order, with gaps allowed.)
 * @returns {{ok: boolean, firstMismatch: {index: number, expected: string}|null}}
 */
export function isSubsequence(sub, full) {
  let j = 0;
  for (let i = 0; i < sub.length; i += 1) {
    while (j < full.length && full[j] !== sub[i]) j += 1;
    if (j === full.length) {
      return { ok: false, firstMismatch: { index: i, expected: sub[i] } };
    }
    j += 1;
  }
  return { ok: true, firstMismatch: null };
}

/**
 * A readable report of where two fingerprints diverge -- printed on test
 * failure so a formatting regression names its own location.
 */
export function diffFingerprints(a, b, labelA = 'A', labelB = 'B') {
  const lines = [];
  const max = Math.max(a.length, b.length);
  let shown = 0;

  for (let i = 0; i < max && shown < 12; i += 1) {
    if (a[i] !== b[i]) {
      lines.push(`  line ${i}:`);
      lines.push(`    ${labelA}: ${a[i] ?? '(end of document)'}`);
      lines.push(`    ${labelB}: ${b[i] ?? '(end of document)'}`);
      shown += 1;
    }
  }

  if (shown === 0 && a.length !== b.length) {
    lines.push(`  same prefix, different length: ${labelA}=${a.length} nodes, ${labelB}=${b.length} nodes`);
  }
  return lines.join('\n') || '  (no differences)';
}

/**
 * Every attribute difference between a template and one of its outputs.
 *
 * The point is to make normalization *visible and bounded* rather than to
 * excuse it. `known` holds the deviations we have measured and documented;
 * `unexpected` holds anything else, and anything in `unexpected` is a real
 * formatting regression that should fail a test.
 *
 * @returns {{known: string[], unexpected: string[]}}
 */
export function attributeDeviations(templateHtml, outputHtml) {
  const collect = (html) => {
    const nodes = [];
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType !== 1) continue;
        const tag = String(child.rawTagName || '').toLowerCase();
        if (!IGNORED_TAGS.has(tag)) nodes.push({ tag, attrs: child.attributes || {} });
        walk(child);
      }
    };
    walk(parse(String(html || '')));
    return nodes;
  };

  const before = collect(templateHtml);
  const after = collect(outputHtml);
  const known = new Set();
  const unexpected = new Set();

  // Align by position among nodes that exist in both. A resolved conditional
  // deletes nodes, so walk the shorter list and match on tag to stay in step.
  let j = 0;
  for (let i = 0; i < before.length && j < after.length; i += 1) {
    if (before[i].tag !== after[j].tag) continue; // node deleted by a conditional
    for (const name of Object.keys(before[i].attrs)) {
      const lower = name.toLowerCase();
      if (IDENTITY_ATTRS.has(lower) || lower.startsWith('data-chunk')) continue;
      if (name in after[j].attrs) continue;
      (KNOWN_NORMALIZED_AWAY.has(lower) ? known : unexpected).add(`${before[i].tag}@${lower} (dropped)`);
    }
    for (const name of Object.keys(after[j].attrs)) {
      const lower = name.toLowerCase();
      if (IDENTITY_ATTRS.has(lower) || lower.startsWith('data-chunk')) continue;
      if (name in before[i].attrs) continue;
      unexpected.add(`${after[j].tag}@${lower} (added)`);
    }
    j += 1;
  }

  return { known: [...known].sort(), unexpected: [...unexpected].sort() };
}

/**
 * Which conditional branches did this output take?
 *
 * Two records are only required to produce identical fingerprints when they
 * resolved every conditional the same way. This derives that signature from
 * the record, so the test can group comparable outputs together instead of
 * demanding that structurally different documents match.
 */
export function branchSignature(record, conditionals) {
  return conditionals
    .map(({ field, negated }) => {
      const present = Object.prototype.hasOwnProperty.call(record ?? {}, field);
      const taken = negated ? !present : present;
      return `${field}=${taken ? 'true' : 'false'}`;
    })
    .sort()
    .join(',') || '(no conditionals)';
}
