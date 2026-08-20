/**
 * The no-invention guarantee.
 *
 * Not one of the four stated acceptance criteria, but it is the reason the
 * product exists: a missed field is an inconvenience, an invented one is a
 * wrong value sitting inside a signed contract. Rule (c) of the prompt asks
 * for this; this test verifies it happened.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadRecords, loadOutput, templateHtml, provenanceBanner } from './helpers/fixtures.js';
import { detectInventedContent, detectVanishedFields, tokenize } from '../server/invention.js';
import { buildGapList } from '../server/gaps.js';
import { findPlaceholders, findConditionals } from '../server/placeholders.js';

test(`no invented values -- ${provenanceBanner()}`, async (t) => {
  for (const entry of loadRecords()) {
    await t.test(`${entry.file} (${entry.format}): every word traces to the template or the record`, () => {
      const output = loadOutput(entry);
      const { gaps } = buildGapList({
        filledHtml: output.html,
        record: entry.record,
        responseText: output.responseText,
      });

      const result = detectInventedContent({
        templateHtml,
        filledHtml: output.html,
        record: entry.record,
        gaps,
      });

      assert.ok(
        result.ok,
        `${entry.file}: ${result.suspicious.length} token(s) appear in the output but came from neither ` +
          `the template nor the record -- this is what a hallucinated value looks like:\n` +
          result.suspicious.map((s) => `    "${s.token}"  in: ...${s.context}...`).join('\n'),
      );
    });
  }
});

test(`no field vanishes silently -- ${provenanceBanner()}`, async (t) => {
  // The worst outcome is not a wrong value; it is a field that was neither
  // filled, nor left as a placeholder, nor reported. Nobody would ever know.
  const conditionalFields = new Set(findConditionals(templateHtml).map((c) => c.field));
  const templateFields = [...new Set(
    findPlaceholders(templateHtml)
      .filter((p) => p.field && !conditionalFields.has(p.field))
      .map((p) => p.field),
  )];

  for (const entry of loadRecords()) {
    await t.test(`${entry.file}: unanswered fields are visible or reported`, () => {
      const output = loadOutput(entry);
      const { gaps } = buildGapList({
        filledHtml: output.html,
        record: entry.record,
        responseText: output.responseText,
      });

      const result = detectVanishedFields({
        templateFields,
        record: entry.record,
        gaps,
        filledHtml: output.html,
      });

      assert.ok(
        result.ok,
        `${entry.file}: field(s) ${result.vanished.join(', ')} were not answered by the record, ` +
          `are not visible in the output, and are not in the gap list. Something was written there ` +
          `and nobody was told.`,
      );
    });
  }
});

test('the invention guard actually catches an invented value (the checker can fail)', () => {
  const template = '<p>Client: {{client_name}}</p><p>Retainer: {{retainer_amount}}</p>';
  const record = { client_name: 'Northwind Trading Ltd' };

  // Honest output: the unanswered field is left alone.
  const honest = '<p>Client: Northwind Trading Ltd</p><p>Retainer: {{retainer_amount}}</p>';
  assert.ok(
    detectInventedContent({ templateHtml: template, filledHtml: honest, record }).ok,
    'an honest fill must pass',
  );

  // Hallucinated output: a plausible retainer nobody supplied.
  const invented = '<p>Client: Northwind Trading Ltd</p><p>Retainer: USD 7,500</p>';
  const caught = detectInventedContent({ templateHtml: template, filledHtml: invented, record });
  assert.equal(caught.ok, false, 'an invented value must be caught');
  assert.ok(
    caught.suspicious.some((s) => s.token.includes('7,500') || s.token === 'usd'),
    `expected the invented amount to be flagged, got: ${caught.suspicious.map((s) => s.token).join(', ')}`,
  );
});

test('legitimate reformatting is not mistaken for invention', () => {
  // Values pulled apart by punctuation must not trip the guard: the tokens are
  // derivable from a record value, so they are not inventions.
  const template = '<p>Dated {{engagement_date}} for {{client_name}}</p>';
  const record = { engagement_date: '12 March 2026', client_name: 'Acme Holdings Ltd' };
  const filled = '<p>Dated 12 March 2026 for Acme Holdings Ltd</p>';

  const result = detectInventedContent({ templateHtml: template, filledHtml: filled, record });
  assert.ok(result.ok, `false positives: ${result.suspicious.map((s) => s.token).join(', ')}`);
});

test('tokenize keeps the parts of a value that matter', () => {
  assert.deepEqual(tokenize('USD 7,500.00'), ['usd', '7,500.00']);
  assert.deepEqual(tokenize('Northwind Trading Ltd'), ['northwind', 'trading', 'ltd']);
  assert.deepEqual(tokenize('a'), []); // single characters carry no signal
});
