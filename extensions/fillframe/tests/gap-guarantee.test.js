/**
 * ACCEPTANCE CRITERION 2
 * "Any known placeholder pattern that survives unfilled in the output HTML must
 *  have a matching gap entry, or the check fails."
 *
 * This is the product's core promise, so it is tested from both directions:
 *
 *   - coverage:  every surviving placeholder has a gap entry (the criterion)
 *   - adversary: the check actually FAILS when coverage is broken, so a passing
 *                run means something. A checker that cannot fail is decoration.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadRecords, loadOutput, provenanceBanner } from './helpers/fixtures.js';
import { buildGapList, verifyGapCoverage } from '../server/gaps.js';
import { findPlaceholders } from '../server/placeholders.js';

test(`gap guarantee -- ${provenanceBanner()}`, async (t) => {
  for (const entry of loadRecords()) {
    await t.test(`${entry.file} (${entry.format}): every surviving placeholder has a gap entry`, () => {
      const output = loadOutput(entry);

      // Build the gap list exactly the way the server does.
      const { gaps } = buildGapList({
        filledHtml: output.html,
        record: entry.record,
        responseText: output.responseText,
      });

      const coverage = verifyGapCoverage(output.html, gaps);

      assert.ok(
        coverage.ok,
        `${entry.file}: ${coverage.missing.length} placeholder(s) survived with no gap entry:\n` +
          coverage.missing.map((m) => `    ${m.raw}  (field: ${m.field})\n      context: ${m.context}`).join('\n'),
      );
    });
  }
});

test('the gap list never depends on the model returning valid JSON', async (t) => {
  const entry = loadRecords().find((r) => Object.keys(r.record).length > 0);
  const output = loadOutput(entry);

  const hostileReplies = [
    '',
    'Sure! I filled everything in for you.',
    '```json\n{ not valid json at all',
    '```json\n{"gaps": "not-an-array"}\n```',
    '```json\n{"gaps": []}\n```', // model claims zero gaps
    null,
    undefined,
  ];

  for (const reply of hostileReplies) {
    await t.test(`survives model reply: ${JSON.stringify(String(reply).slice(0, 40))}`, () => {
      const { gaps } = buildGapList({
        filledHtml: output.html,
        record: entry.record,
        responseText: reply,
      });
      const coverage = verifyGapCoverage(output.html, gaps);

      assert.ok(
        coverage.ok,
        'the deterministic scan must cover every surviving placeholder even when the model says nothing useful',
      );

      const survivors = findPlaceholders(output.html);
      assert.equal(
        gaps.length >= survivors.length,
        true,
        `expected at least ${survivors.length} gap(s) from the scan alone, got ${gaps.length}`,
      );
    });
  }
});

test('the coverage check fails when a gap is missing (the checker can fail)', () => {
  const filled = '<p>Client: Acme Ltd</p><p>Fee: {{fee_rate}}</p><p>Ref: [[matter_ref]]</p>';

  // Truthful list -> passes.
  const honest = [
    { field: 'fee_rate', reason: 'not answered' },
    { field: 'matter_ref', reason: 'not answered' },
  ];
  assert.ok(verifyGapCoverage(filled, honest).ok, 'a complete gap list must pass');

  // One entry removed -> must fail, naming the field it lost.
  const incomplete = [{ field: 'fee_rate', reason: 'not answered' }];
  const result = verifyGapCoverage(filled, incomplete);
  assert.equal(result.ok, false, 'an incomplete gap list must FAIL the check');
  assert.deepEqual(result.missing.map((m) => m.field), ['matter_ref']);

  // Empty list -> must fail with both.
  const empty = verifyGapCoverage(filled, []);
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.missing.map((m) => m.field).sort(), ['fee_rate', 'matter_ref']);
});

test('a field the record answers but the fill missed is flagged as a fill failure', () => {
  // This is a different, more serious condition than "the record had no value":
  // the data was there and did not make it in. The reason text must say so.
  const { gaps } = buildGapList({
    filledHtml: '<p>Fee: {{fee_rate}}</p>',
    record: { fee_rate: 'USD 450' },
    responseText: '',
  });

  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].field, 'fee_rate');
  assert.equal(gaps[0].kind, 'fillable_but_unfilled');
  assert.match(gaps[0].reason, /record HAS a value/i);
});
