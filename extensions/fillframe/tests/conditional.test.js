/**
 * ACCEPTANCE CRITERION 1
 * "Conditional sections resolve correctly on both branches, tested explicitly
 *  with at least one template that has a real conditional section."
 *
 * The template has two, in two different syntaxes:
 *   {{#if governing_law}}...{{else}}...{{/if}}   -- mustache, with an else
 *   [IF retainer_amount]...[END IF]              -- bracket, no else
 *
 * Both are exercised on both branches, and the test fails if a marker survives.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadRecords, loadOutput, templateHtml, templateConditionals, provenanceBanner } from './helpers/fixtures.js';
import { findConditionals, htmlToText } from '../server/placeholders.js';

/** What each branch must and must not say, keyed by the controlling field. */
const BRANCHES = {
  governing_law: {
    whenTrue: 'This engagement is governed by the laws of',
    whenFalse: 'has not yet been agreed',
  },
  retainer_amount: {
    whenTrue: 'An initial retainer of',
    whenFalse: null, // no else branch: the section is simply absent
  },
};

const MARKER_PATTERNS = [
  /\{\{\s*#\s*(if|unless)\b/i,
  /\{\{\s*\/\s*(if|unless)\s*\}\}/i,
  /\{\{\s*else\s*\}\}/i,
  /\[\s*IF\s+[\w.\- ]+\]/i,
  /\[\s*END\s*IF\s*\]/i,
  /\[\s*ELSE\s*\]/i,
];

test(`conditional sections -- ${provenanceBanner()}`, async (t) => {
  const records = loadRecords();

  assert.ok(templateConditionals.length >= 1, 'the template must contain at least one real conditional section');
  assert.equal(templateConditionals.length, 2, 'expected exactly two conditionals in the fixture template');

  // Every conditional must be exercised on BOTH branches across the record set.
  for (const { field, negated } of templateConditionals) {
    const taken = (record) => {
      const present = Object.prototype.hasOwnProperty.call(record, field);
      return negated ? !present : present;
    };
    const trueRecords = records.filter((r) => taken(r.record));
    const falseRecords = records.filter((r) => !taken(r.record));

    await t.test(`"${field}" is exercised on both branches`, () => {
      assert.ok(trueRecords.length > 0, `no record takes the TRUE branch of ${field}`);
      assert.ok(falseRecords.length > 0, `no record takes the FALSE branch of ${field}`);
    });
  }

  for (const entry of records) {
    await t.test(`${entry.file} (${entry.format}) resolves every conditional`, () => {
      const output = loadOutput(entry);
      const text = htmlToText(output.html);

      // No marker of any syntax may survive, on either branch.
      for (const pattern of MARKER_PATTERNS) {
        assert.ok(
          !pattern.test(text),
          `an unresolved conditional marker matching ${pattern} survived in ${entry.file}:\n${excerpt(text, pattern)}`,
        );
      }
      assert.equal(
        findConditionals(output.html).length,
        0,
        `findConditionals() still reports unresolved sections in ${entry.file}`,
      );

      // The correct branch, and only the correct branch, is present.
      for (const { field, negated } of templateConditionals) {
        const spec = BRANCHES[field];
        if (!spec) continue;

        const present = Object.prototype.hasOwnProperty.call(entry.record, field);
        const takesTrue = negated ? !present : present;

        if (takesTrue) {
          assert.ok(
            text.includes(spec.whenTrue),
            `${entry.file}: record answers "${field}", so the TRUE branch text ("${spec.whenTrue}") must appear`,
          );
          if (spec.whenFalse) {
            assert.ok(
              !text.includes(spec.whenFalse),
              `${entry.file}: TRUE branch taken for "${field}" but FALSE branch text also survived`,
            );
          }
        } else {
          assert.ok(
            !text.includes(spec.whenTrue),
            `${entry.file}: record does not answer "${field}", so the TRUE branch text must be gone`,
          );
          if (spec.whenFalse) {
            assert.ok(
              text.includes(spec.whenFalse),
              `${entry.file}: FALSE branch taken for "${field}", so its text ("${spec.whenFalse}") must appear`,
            );
          }
        }
      }
    });
  }
});

test('an absent conditional field is NOT reported as a gap', async () => {
  // Rule (b): a conditional whose field is missing resolves to its false branch.
  // That is a complete, correct document -- not a hole someone must fill in.
  const records = loadRecords();
  const controlFields = new Set(templateConditionals.map((c) => c.field));

  for (const entry of records) {
    const output = loadOutput(entry);
    const conditionalOnlyGaps = (output.gaps ?? []).filter((g) => {
      if (!controlFields.has(g.field)) return false;
      // The field is legitimately a gap if it ALSO appears as a plain
      // placeholder inside a branch that was actually taken.
      return !htmlToText(output.html).includes(g.field);
    });

    assert.deepEqual(
      conditionalOnlyGaps.map((g) => g.field),
      [],
      `${entry.file}: a conditional resolving to its false branch was wrongly reported as a gap`,
    );
  }
});

function excerpt(text, pattern) {
  const m = pattern.exec(text);
  if (!m) return '(not found)';
  const i = Math.max(0, m.index - 60);
  return `  ...${text.slice(i, m.index + 90).replace(/\s+/g, ' ')}...`;
}
