/**
 * The placeholder registry.
 *
 * This module is the single source of truth for what FillFrame considers a
 * "placeholder". The fill prompt, the gap scanner, and the tests all import
 * from here, so the three can never drift apart -- if a pattern is fillable it
 * is also scannable, and if it survives unfilled it becomes a gap.
 *
 * Field detection operates on TEXT NODES ONLY. A CSS rule like `p { margin: 0 }`
 * or an attribute value can therefore never be mistaken for a placeholder.
 */

import { parse } from 'node-html-parser';

/** Inline tags Word sprinkles through a paragraph that carry no meaning. */
const WORD_NOISE_TAGS = 'span|b|i|u|em|strong|font|sub|sup|small|o:p|w:[a-z]+';

const NBSP = new RegExp(String.fromCharCode(160), "g");

/* ------------------------------------------------------------------ *
 * Conditional sections
 * ------------------------------------------------------------------ */

export const CONDITIONAL_PATTERNS = {
  open: /\{\{\s*#\s*(if|unless)\s+([\w.\- ]+?)\s*\}\}/gi,
  else: /\{\{\s*else\s*\}\}/gi,
  close: /\{\{\s*\/\s*(if|unless)\s*\}\}/gi,
  bracketOpen: /\[\s*IF\s+([\w.\- ]+?)\s*\]/gi,
  bracketElse: /\[\s*ELSE\s*\]/gi,
  bracketClose: /\[\s*END\s*IF\s*\]/gi,
};

/* ------------------------------------------------------------------ *
 * Field placeholders, most-specific first.
 *
 * Order is load-bearing: `{{x}}` must be consumed before `{x}` can see it, and
 * `[[x]]` before `[X]`. scanText() masks each match so later, looser patterns
 * cannot match inside an already-claimed region.
 * ------------------------------------------------------------------ */

export const FIELD_PATTERNS = [
  { kind: 'mustache2', re: /\{\{\s*([\w.\- ]+?)\s*\}\}/g },
  { kind: 'bracket2', re: /\[\[\s*([\w.\- ]+?)\s*\]\]/g },
  { kind: 'angle2', re: /<<\s*([\w.\- ]+?)\s*>>/g },
  // Single square brackets only when SHOUTING, so ordinary prose such as
  // "[see Schedule A]" is not mistaken for a field.
  { kind: 'bracket1', re: /\[([A-Z][A-Z0-9_ .\-]{1,60}?)\]/g },
  { kind: 'mustache1', re: /\{\s*([a-zA-Z][\w.\- ]{0,60}?)\s*\}/g },
  // A run of underscores: a blank to be filled in. Carries no field name.
  { kind: 'blank', re: /_{4,}/g },
];

/** Canonical form of a field name, for matching against record keys. */
export function canonicalizeField(name) {
  if (name == null) return null;
  return String(name)
    .replace(NBSP, ' ')
    .trim()
    .toLowerCase()
    .replace(/[\s\-]+/g, '_')
    .replace(/_{2,}/g, '_');
}

/** Word writes non-breaking spaces liberally; treat them as ordinary spaces. */
function normalizeText(text) {
  return String(text).replace(NBSP, ' ');
}

/**
 * Find every placeholder in a plain-text string.
 * @returns {Array<{raw:string, field:string|null, kind:string, start:number, end:number}>}
 */
export function scanText(text) {
  const original = normalizeText(text);
  // Working copy: matched regions are blanked out with spaces of equal length,
  // so indices stay aligned with `original` while blocking overlapping matches.
  let working = original;
  const found = [];

  for (const { kind, re } of FIELD_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(working)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      found.push({
        raw: original.slice(start, end),
        field: kind === 'blank' ? null : canonicalizeField(m[1]),
        kind,
        start,
        end,
      });
      working = working.slice(0, start) + ' '.repeat(end - start) + working.slice(end);
      re.lastIndex = end;
    }
  }

  return found.sort((a, b) => a.start - b.start);
}

/** True if this text is a conditional marker rather than a field. */
function isConditionalMarker(raw) {
  return /^\{\{\s*(#|\/|else)/i.test(raw) || /^\[\s*(IF\s|ELSE\s*\]|END\s*IF)/i.test(raw);
}

/**
 * Walk an HTML document and collect placeholders from text nodes only.
 * `context` is the surrounding text so a human reading the gap list can find it.
 */
export function findPlaceholders(html) {
  if (!html) return [];
  const root = parse(String(html));
  const out = [];

  const visit = (node) => {
    if (node.nodeType === 3) {
      const text = decodeEntities(node.rawText || '');
      if (!/[{[<_]/.test(text)) return;
      for (const hit of scanText(text)) {
        if (isConditionalMarker(hit.raw)) continue;
        out.push({
          raw: hit.raw,
          field: hit.field,
          kind: hit.kind,
          context: contextAround(text, hit.start, hit.end),
        });
      }
      return;
    }
    const tag = (node.rawTagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style') return;
    for (const child of node.childNodes || []) visit(child);
  };

  visit(root);
  return out;
}

/** Conditional sections present in the document, with their controlling field. */
export function findConditionals(html) {
  if (!html) return [];
  const text = htmlToText(html);
  const out = [];
  const seen = new Set();

  const collect = (re, syntax) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const negated = String(m[1] || '').toLowerCase() === 'unless';
      const field = canonicalizeField(m[2] !== undefined ? m[2] : m[1]);
      const key = `${field}:${negated}:${syntax}`;
      if (field && !seen.has(key)) {
        seen.add(key);
        out.push({ field, negated, raw: m[0], syntax });
      }
    }
  };

  collect(CONDITIONAL_PATTERNS.open, 'mustache');
  collect(CONDITIONAL_PATTERNS.bracketOpen, 'bracket');
  return out;
}

/**
 * Repair placeholders that Word has shredded across inline runs.
 *
 * Typing `{{client_name}}` into Word very often produces markup like
 *   {{client<span lang="en-US">_name</span>}}
 * because a spell-check mark, an autocorrect, or a stray formatting change
 * split the text into separate runs. A scanner looking for `{{client_name}}`
 * then finds nothing: the field is silently never filled, and -- worse -- the
 * gap scanner does not see it either, so it vanishes from the gap list too.
 *
 * We rewrite a span only when stripping the inline tags yields a VALID
 * placeholder, so this can never damage prose that merely contains a brace.
 *
 * @returns {{html: string, healed: Array<{from: string, to: string}>}}
 */
export function healFragmentedPlaceholders(html) {
  if (!html) return { html: '', healed: [] };

  const inline = `(?:<\\/?(?:${WORD_NOISE_TAGS})\\b[^>]*>)`;
  const body = `(?:[^<>{}\\[\\]]|${inline})`;
  const healed = [];

  /**
   * Collapsing the tags inside a placeholder can strand a partner tag that
   * lives OUTSIDE the matched span, e.g.
   *   <span>[[matter</span>_ref]]
   * where the `</span>` we are about to delete belongs to a `<span>` that
   * opened before the match. Dropping it blindly leaves unbalanced markup.
   *
   * So: re-emit the unpaired tags around the collapsed placeholder. A close
   * with no open inside goes after it (its opener precedes the match); an open
   * with no close inside goes before it (its closer follows the match).
   */
  const rebalance = (inner, collapsed) => {
    const stack = [];
    const orphanCloses = [];
    const tagRe = /<(\/?)([a-z0-9:]+)\b[^>]*>/gi;
    let t;
    while ((t = tagRe.exec(inner)) !== null) {
      if (t[1] === '/') {
        if (stack.length) stack.pop();
        else orphanCloses.push(t[0]);
      } else {
        stack.push(t[0]);
      }
    }
    return stack.join('') + collapsed + orphanCloses.join('');
  };

  const delimiters = [
    { open: '\\{\\{', close: '\\}\\}', wrap: (f) => `{{${f}}}` },
    { open: '\\[\\[', close: '\\]\\]', wrap: (f) => `[[${f}]]` },
    { open: '<<', close: '>>', wrap: (f) => `<<${f}>>` },
  ];

  let result = String(html);

  for (const { open, close, wrap } of delimiters) {
    const re = new RegExp(`${open}(${body}*?)${close}`, 'gi');
    result = result.replace(re, (match, inner) => {
      if (!/<[^>]+>/.test(inner)) return match; // nothing was split
      const stripped = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(NBSP, ' ').trim();
      if (!/^[\w.\- ]{1,60}$/.test(stripped)) return match; // not a field name
      const replacement = rebalance(inner, wrap(stripped));
      healed.push({ from: match, to: replacement });
      return replacement;
    });
  }

  // Conditional markers get shredded too: {{#if <span>governing_law</span>}}
  const condRe = new RegExp(`\\{\\{(${body}*?)\\}\\}`, 'gi');
  result = result.replace(condRe, (match, inner) => {
    if (!/<[^>]+>/.test(inner)) return match;
    const stripped = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(NBSP, ' ').trim();
    if (!/^(#\s*(if|unless)\s+[\w.\- ]+|\/\s*(if|unless)|else)$/i.test(stripped)) return match;
    const replacement = rebalance(inner, `{{${stripped}}}`);
    healed.push({ from: match, to: replacement });
    return replacement;
  });

  return { html: result, healed };
}

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

const ENTITIES = {
  '&nbsp;': ' ', '&#160;': ' ', '&amp;': '&', '&lt;': '<',
  '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'",
};

export function decodeEntities(text) {
  return String(text).replace(/&(?:nbsp|amp|lt|gt|quot|apos|#39|#160);/g, (e) => ENTITIES[e] || e);
}

/** Flatten HTML to its visible text. */
export function htmlToText(html) {
  if (!html) return '';
  const root = parse(String(html));
  return normalizeText(decodeEntities(root.structuredText || root.text || ''));
}

function contextAround(text, start, end, radius = 40) {
  const before = text.slice(Math.max(0, start - radius), start).replace(/\s+/g, ' ');
  const after = text.slice(end, end + radius).replace(/\s+/g, ' ');
  return `${before}${text.slice(start, end)}${after}`.trim();
}
