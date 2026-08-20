/**
 * Fixture loading for the acceptance tests.
 *
 * Outputs come from one of two places, and which one is in play is always
 * reported rather than inferred:
 *
 *   recorded  -- tests/fixtures/recorded/NN.json, captured from the live API by
 *                `npm run test:record`. Authoritative: these prove the real
 *                integration behaves.
 *   simulated -- produced locally by simulate-fill.js. Proves the CHECKERS work.
 *                Does not prove anything about SuperDocs.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseRecord } from '../../server/record.js';
import { findConditionals } from '../../server/placeholders.js';
import { simulateFill } from './simulate-fill.js';
import { buildGapList } from '../../server/gaps.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.resolve(HERE, '..', 'fixtures');
const RECORDS_DIR = path.join(FIXTURES, 'records');
const RECORDED_DIR = path.join(FIXTURES, 'recorded');

export const templateHtml = readFileSync(path.join(FIXTURES, 'template.html'), 'utf8');
export const templateConditionals = findConditionals(templateHtml);

/** Records that came from free text carry their extracted values here. */
function extractedRecordFor(id) {
  const file = path.join(RECORDED_DIR, `${id}.json`);
  if (!existsSync(file)) return null;
  const recorded = JSON.parse(readFileSync(file, 'utf8'));
  return recorded.record ?? null;
}

/**
 * Load all ten sample records.
 * @returns {Array<{id, file, format, record, needsExtraction, raw}>}
 */
export function loadRecords() {
  return readdirSync(RECORDS_DIR)
    .filter((f) => /^\d+\.(json|csv|txt)$/.test(f))
    .sort()
    .map((file) => {
      const id = file.replace(/\.[^.]+$/, '');
      const raw = readFileSync(path.join(RECORDS_DIR, file), 'utf8');
      const parsed = parseRecord(raw);

      // Free text cannot be parsed offline. If a recording exists it carries the
      // record SuperDocs extracted; otherwise the record is empty and the test
      // still exercises the "nothing is answered" path, which is a valid case.
      const record = parsed.needsExtraction ? (extractedRecordFor(id) ?? {}) : parsed.record;

      return { id, file, format: parsed.format, record, needsExtraction: parsed.needsExtraction, raw };
    });
}

/**
 * The filled output for one record.
 * @returns {{html: string, gaps: Array, responseText: string, source: 'recorded'|'simulated'}}
 */
export function loadOutput(entry) {
  const file = path.join(RECORDED_DIR, `${entry.id}.json`);
  if (existsSync(file)) {
    const recorded = JSON.parse(readFileSync(file, 'utf8'));
    const html = recorded.filledHtml ?? '';
    const responseText = recorded.responseText ?? '';

    // Recompute the gap list from the RAW recorded response rather than reusing
    // the list that was stored alongside it.
    //
    // A fixture is a record of what the API returned, not of what our code
    // concluded about it. Storing the conclusion would mean every improvement
    // to the gap logic needed ~13 operations of re-recording to take effect --
    // and, worse, the tests would keep asserting against yesterday's logic while
    // the server ran today's.
    const { gaps } = buildGapList({ filledHtml: html, record: entry.record, responseText });

    return { html, gaps, responseText, source: 'recorded' };
  }

  const { html, gaps } = simulateFill(templateHtml, entry.record);
  return { html, gaps, responseText: '', source: 'simulated' };
}

/** True when at least one live recording exists. */
export function hasRecordings() {
  if (!existsSync(RECORDED_DIR)) return false;
  return readdirSync(RECORDED_DIR).some((f) => f.endsWith('.json'));
}

/** One line, printed once per acceptance test, saying what is being proven. */
export function provenanceBanner() {
  return hasRecordings()
    ? 'fixtures: RECORDED from the live SuperDocs API -- these results are authoritative.'
    : 'fixtures: SIMULATED locally -- this proves the checkers work, NOT that SuperDocs behaves. Run `npm run test:record` once your API key is in .env.';
}
