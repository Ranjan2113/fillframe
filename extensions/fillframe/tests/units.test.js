/**
 * Unit tests for the pieces the acceptance criteria stand on.
 * These never touch the network and never need a fixture.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  findPlaceholders, findConditionals, healFragmentedPlaceholders,
  canonicalizeField, scanText,
} from '../server/placeholders.js';
import { parseRecord, detectFormat, splitCsvLine, flattenObject, normalizeRecord } from '../server/record.js';
import { extractModelPayload, normalizeModelGaps } from '../server/gaps.js';

/* ------------------------------------------------------------------ *
 * Placeholder detection
 * ------------------------------------------------------------------ */

test('every documented placeholder syntax is detected', () => {
  const html = `<p>{{a_field}} {b_field} [[c_field]] [D_FIELD] &lt;&lt;e_field&gt;&gt; ______</p>`;
  const kinds = findPlaceholders(html).map((p) => `${p.kind}:${p.field}`);

  // Results come back in DOCUMENT order, not pattern-registry order, so a gap
  // list reads top-to-bottom the way the document does.
  assert.deepEqual(kinds, [
    'mustache2:a_field',
    'mustache1:b_field',
    'bracket2:c_field',
    'bracket1:d_field',
    'angle2:e_field',
    'blank:null',
  ]);
});

test('CSS and prose are never mistaken for placeholders', () => {
  const html = `
    <style>p { margin: 0in; font-size: 11pt }</style>
    <p>Please see [Schedule A] and clause {4} of the annex.</p>
    <p data-note="{not_a_field}">Body text.</p>`;
  const fields = findPlaceholders(html).map((p) => p.field);

  assert.ok(!fields.includes('margin'), 'a CSS declaration must not become a field');
  assert.ok(!fields.includes('font_size'), 'a CSS declaration must not become a field');
  assert.ok(!fields.includes('schedule_a'), 'sentence-case prose in brackets must not become a field');
  assert.ok(!fields.includes('not_a_field'), 'an attribute value must not become a field');
});

test('conditional markers are not counted as fields', () => {
  const html = '<p>{{#if governing_law}}Governed by {{governing_law}}.{{else}}TBC.{{/if}}</p>';
  const fields = findPlaceholders(html).map((p) => p.field);
  assert.deepEqual(fields, ['governing_law'], 'only the inner placeholder counts, not the if/else/end markers');
});

test('both conditional syntaxes are found, with their controlling field', () => {
  const html = '<p>{{#if a}}x{{/if}}</p><p>{{#unless b}}y{{/unless}}</p><p>[IF c]z[END IF]</p>';
  const found = findConditionals(html).map((c) => `${c.syntax}:${c.field}:${c.negated}`);
  assert.deepEqual(found.sort(), ['bracket:c:false', 'mustache:a:false', 'mustache:b:true']);
});

test('field names canonicalize across separator styles', () => {
  for (const variant of ['client_name', 'Client Name', 'CLIENT-NAME', ' client  name ', 'Client_Name']) {
    assert.equal(canonicalizeField(variant), 'client_name', `"${variant}" should canonicalize to client_name`);
  }
});

test('overlapping delimiters resolve most-specific-first', () => {
  // `{{x}}` must be read as one mustache2, never as `{` + `{x}` + `}`.
  assert.deepEqual(scanText('{{x}}').map((h) => h.kind), ['mustache2']);
  assert.deepEqual(scanText('[[y]]').map((h) => h.kind), ['bracket2']);
});

/* ------------------------------------------------------------------ *
 * Word run-fragmentation healing
 * ------------------------------------------------------------------ */

test('placeholders split across Word runs are healed', () => {
  // The single most common real-world failure: Word splits the text of a
  // placeholder across runs, so nothing matches and the field silently
  // disappears from BOTH the fill and the gap list.
  const mangled = '<p>Client: {{client<span lang="EN-GB">_name</span>}}</p>';

  assert.deepEqual(findPlaceholders(mangled).map((p) => p.field), [], 'precondition: undetectable before healing');

  const { html, healed } = healFragmentedPlaceholders(mangled);
  assert.equal(healed.length, 1);
  assert.deepEqual(findPlaceholders(html).map((p) => p.field), ['client_name']);
});

test('healing never leaves unbalanced markup', () => {
  const countTags = (s) => {
    let open = 0, close = 0, m;
    const re = /<(\/?)[a-z0-9:]+\b[^>]*>/gi;
    while ((m = re.exec(s)) !== null) (m[1] === '/' ? close++ : open++);
    return open - close;
  };

  for (const input of [
    '<span style="color:red">[[matter</span>_ref]]',   // closer inside the match
    '{{client<span class="x">_name}}</span>',           // opener inside the match
    '{{a<b>_b</b>}}',                                   // balanced inside
    '<i>{{#if <span>gl</span>}}</i>',                   // conditional marker split
  ]) {
    const { html } = healFragmentedPlaceholders(input);
    assert.equal(countTags(html), countTags(input), `tag balance changed for: ${input}\n  -> ${html}`);
  }
});

test('healing leaves ordinary prose alone', () => {
  const prose = '<p>The result was {{ 2 + <b>2</b> }} which is not a field.</p>';
  const { html, healed } = healFragmentedPlaceholders(prose);
  assert.equal(healed.length, 0);
  assert.equal(html, prose);
});

/* ------------------------------------------------------------------ *
 * Record parsing
 * ------------------------------------------------------------------ */

test('format auto-detection', () => {
  assert.equal(detectFormat('{"a":1}'), 'json');
  assert.equal(detectFormat('[{"a":1}]'), 'json');
  assert.equal(detectFormat('name,ref\nAcme,A-1'), 'csv');
  assert.equal(detectFormat('Hi, please open a matter for Acme.'), 'freetext');
  assert.equal(detectFormat('{not valid json'), 'freetext');
  assert.equal(detectFormat(''), 'freetext');
});

test('two rows of data are not mistaken for a CSV header row', () => {
  // Both lines numeric/date-like -> there is no header here, so this is not a
  // "field: value" record and must fall through to free-text extraction.
  assert.equal(detectFormat('1,2,3\n4,5,6'), 'freetext');
  assert.equal(detectFormat('2026-01-01,2026-02-01\n2026-03-01,2026-04-01'), 'freetext');
});

test('CSV splitting honours quotes and embedded commas', () => {
  assert.deepEqual(
    splitCsvLine('"Acme, Inc.",A-1,"He said ""hi"""'),
    ['Acme, Inc.', 'A-1', 'He said "hi"'],
  );
});

test('CSV arity is strict, and an empty trailing cell means ABSENT', () => {
  // Strict arity on purpose. Being lenient here would misread two-line prose
  // ("Hi there,\nplease help") as a header row plus values, which is a far
  // worse failure than asking for a trailing comma.
  assert.equal(detectFormat('a,b,c\n1,2'), 'freetext', 'mismatched cell counts must NOT be read as CSV');

  // The shape a spreadsheet actually exports when a cell is blank.
  const { record, format } = parseRecord('a,b,c\n1,2,');
  assert.equal(format, 'csv');
  assert.equal(record.a, '1');
  assert.equal(record.b, '2');
  assert.ok(!('c' in record), 'an empty trailing cell must be ABSENT, not an empty string');
});

test('empty values are dropped so absent stays absent', () => {
  // This is the distinction the whole product rests on: an empty value must
  // never be filled in as "", it must be reported as a gap.
  const { record } = parseRecord('{"a":"x","b":"","c":null,"d":"  ","e":"N/A"}');
  assert.deepEqual(Object.keys(record), ['a']);
});

test('nested JSON flattens and aliases to underscore form', () => {
  const { record } = parseRecord('{"client":{"name":"Acme","address":"1 Road"}}');
  assert.equal(record['client.name'], 'Acme');
  assert.equal(record.client_name, 'Acme', 'dotted keys must alias to underscore form to match {{client_name}}');
});

test('flattenObject joins scalar arrays and indexes object arrays', () => {
  assert.deepEqual(flattenObject({ tags: ['a', 'b'] }), { tags: 'a, b' });
  assert.deepEqual(flattenObject({ ps: [{ n: 'x' }] }), { 'ps.0.n': 'x' });
});

test('an explicit value always beats an aliased one', () => {
  const { record } = normalizeRecord({ 'client.name': 'Nested', client_name: 'Explicit' });
  assert.equal(record.client_name, 'Explicit');
});

/* ------------------------------------------------------------------ *
 * Model payload parsing
 * ------------------------------------------------------------------ */

test('the model payload is extracted from prose and fences', () => {
  const reply = 'Sure, here you go.\n```json\n{"gaps":[{"field":"fee_rate","reason":"absent"}]}\n```\nHope that helps!';
  const payload = extractModelPayload(reply);
  assert.equal(payload.gaps[0].field, 'fee_rate');
});

test('the LAST fenced block wins when the model restates the schema', () => {
  const reply = '```json\n{"gaps":[{"field":"schema_example"}]}\n```\nNow the real answer:\n```json\n{"gaps":[{"field":"real_answer"}]}\n```';
  assert.equal(extractModelPayload(reply).gaps[0].field, 'real_answer');
});

test('malformed model replies degrade to null instead of throwing', () => {
  for (const bad of ['', null, undefined, 'no json here', '```json\n{oops', '{"unclosed":']) {
    assert.doesNotThrow(() => extractModelPayload(bad));
  }
  assert.equal(extractModelPayload('no json here'), null);
});

test('gap entries are normalized from every shape the model might use', () => {
  assert.deepEqual(
    normalizeModelGaps({ gaps: ['Fee Rate', { field: 'matter_ref', reason: 'missing' }, { name: 'x' }, null, 42] })
      .map((g) => g.field),
    ['fee_rate', 'matter_ref', 'x'],
  );
});
