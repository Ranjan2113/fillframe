/**
 * A deterministic reference filler.
 *
 * This is NOT how FillFrame fills documents in production -- SuperDocs does
 * that. This is the reference implementation of what a CORRECT fill looks like,
 * and it exists for one reason: a test that has never executed is not a test.
 *
 * Without recorded API fixtures (which need a key), the acceptance tests would
 * all skip, and the day the key arrives we would be running four checkers that
 * have never once run. Here they run against a known-good filler from the
 * start, so if they later fail against real output, the failure is evidence
 * about the model rather than a bug in the checker.
 *
 * Every output produced this way is labelled `source: 'simulated'` and the test
 * reporter says so out loud. Simulated passes prove the harness. Only recorded
 * fixtures prove the integration.
 */

import { canonicalizeField } from '../../server/placeholders.js';

/**
 * Fill a template the way the prompt's rules say it should be filled.
 * @returns {{html: string, gaps: Array<{field: string, reason: string}>}}
 */
export function simulateFill(templateHtml, record = {}) {
  const has = (field) => Object.prototype.hasOwnProperty.call(record, field);
  const gaps = [];
  let html = String(templateHtml);

  /* -- Rule (b): resolve every conditional, delete markers and losing branch -- */

  // {{#if f}}A{{else}}B{{/if}}  and  {{#unless f}}A{{else}}B{{/unless}}
  html = html.replace(
    /\{\{\s*#\s*(if|unless)\s+([\w.\- ]+?)\s*\}\}([\s\S]*?)\{\{\s*\/\s*\1\s*\}\}/gi,
    (_match, keyword, rawField, inner) => {
      const field = canonicalizeField(rawField);
      const parts = inner.split(/\{\{\s*else\s*\}\}/i);
      const whenTrue = parts[0] ?? '';
      const whenFalse = parts[1] ?? '';
      const present = has(field);
      const taken = keyword.toLowerCase() === 'unless' ? !present : present;
      return taken ? whenTrue : whenFalse;
    },
  );

  // [IF f] ... [END IF]
  html = html.replace(
    /\[\s*IF\s+([\w.\- ]+?)\s*\]([\s\S]*?)\[\s*END\s*IF\s*\]/gi,
    (_match, rawField, inner) => {
      const field = canonicalizeField(rawField);
      const parts = inner.split(/\[\s*ELSE\s*\]/i);
      return has(field) ? (parts[0] ?? '') : (parts[1] ?? '');
    },
  );

  /* -- Rules (a) and (c): fill what the record answers, never invent -------- */

  const substitute = (re, fieldFrom) => {
    html = html.replace(re, (match, ...groups) => {
      const field = canonicalizeField(fieldFrom(groups));
      if (!field) return match;
      if (has(field)) return escapeHtml(record[field]);
      if (!gaps.some((g) => g.field === field)) {
        gaps.push({ field, reason: 'The record does not answer this field.' });
      }
      return match; // rule (c): leave it exactly as it was
    });
  };

  substitute(/\{\{\s*([\w.\- ]+?)\s*\}\}/g, (g) => g[0]);
  substitute(/\[\[\s*([\w.\- ]+?)\s*\]\]/g, (g) => g[0]);
  substitute(/&lt;&lt;\s*([\w.\- ]+?)\s*&gt;&gt;/g, (g) => g[0]);
  substitute(/<<\s*([\w.\- ]+?)\s*>>/g, (g) => g[0]);
  substitute(/\[([A-Z][A-Z0-9_ .\-]{1,60}?)\]/g, (g) => g[0]);
  substitute(/\{\s*([a-zA-Z][\w.\- ]{0,60}?)\s*\}/g, (g) => g[0]);

  // Underscore blanks carry no field name, so they are always left alone and
  // always reported -- the conservative reading of rule (c).
  let blankIndex = 0;
  for (const _m of String(html).matchAll(/_{4,}/g)) {
    blankIndex += 1;
    gaps.push({
      field: `unnamed_blank_${blankIndex}`,
      reason: 'A blank with no field name could not be matched to a record value.',
    });
  }

  return { html, gaps };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
