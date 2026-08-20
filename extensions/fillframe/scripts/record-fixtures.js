/**
 * Record live SuperDocs output for the ten sample records.
 *
 * This is the ONLY command in the project that spends a meaningful amount of
 * quota. It runs each of the ten records through the real API once and writes
 * the result to tests/fixtures/recorded/, after which `npm test` replays those
 * files forever at zero cost.
 *
 * Cost: about 13 operations (10 fills + 3 free-text extractions).
 *
 *   npm run test:record -- --yes
 *
 * Without --yes it prints the plan and exits, so nobody spends quota by
 * autocompleting a command.
 */

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isKeyConfigured } from '../server/config.js';
import * as sd from '../server/superdocs.js';
import { parseRecord, recordFromExtractionResponse } from '../server/record.js';
import { buildFillPrompt, buildExtractionPrompt, parseExtractionTable } from '../server/prompt.js';
import { extractModelPayload, buildGapList } from '../server/gaps.js';
import { healFragmentedPlaceholders, findPlaceholders } from '../server/placeholders.js';
import { analyzeResult } from '../server/fill.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', 'tests', 'fixtures');
const RECORDS_DIR = path.join(FIXTURES, 'records');
const OUT_DIR = path.join(FIXTURES, 'recorded');

const templateHtml = healFragmentedPlaceholders(readFileSync(path.join(FIXTURES, 'template.html'), 'utf8')).html;

const TEMPLATE_FIELDS = [...new Set(findPlaceholders(templateHtml).filter((p) => p.field).map((p) => p.field))];

const argv = process.argv.slice(2);
const CONFIRMED = argv.includes('--yes') || argv.includes('-y');
const ONLY = argv.find((a) => /^--only=/.test(a))?.split('=')[1] ?? null;

async function main() {
  const files = readdirSync(RECORDS_DIR)
    .filter((f) => /^\d+\.(json|csv|txt)$/.test(f))
    .filter((f) => !ONLY || f.startsWith(ONLY))
    .sort();

  const freeText = files.filter((f) => f.endsWith('.txt')).length;
  const estimate = files.length + freeText;

  console.log('\nRecord live fixtures');
  console.log('====================\n');
  console.log(`records          : ${files.length}`);
  console.log(`free-text extracts: ${freeText}`);
  console.log(`estimated cost   : ~${estimate} operations of your monthly 500\n`);

  if (!isKeyConfigured()) {
    console.log('SUPERDOCS_API_KEY is not set. Copy .env.example to .env first.\n');
    process.exit(1);
  }

  if (!CONFIRMED) {
    console.log('This spends quota. Re-run with --yes to go ahead:\n');
    console.log('    npm run test:record -- --yes\n');
    process.exit(0);
  }

  mkdirSync(OUT_DIR, { recursive: true });

  let failures = 0;
  for (const file of files) {
    const id = file.replace(/\.[^.]+$/, '');
    process.stdout.write(`  ${file.padEnd(10)} `);

    try {
      const raw = readFileSync(path.join(RECORDS_DIR, file), 'utf8');
      const parsed = parseRecord(raw);
      let record = parsed.record;

      // Free text needs an extraction pass before it can fill anything.
      if (parsed.needsExtraction) {
        const extraction = await sd.chat({
          message: buildExtractionPrompt(raw, TEMPLATE_FIELDS),
          sessionId: `fillframe-record-extract-${id}-${Date.now()}`,
          documentHtml: '<p>record extraction</p>',
        });
        const extracted = recordFromExtractionResponse(extraction, { parseExtractionTable, extractModelPayload });
        record = extracted.record;
        process.stdout.write(`extracted ${Object.keys(record).length} field(s) ... `);
      }

      const result = await sd.chat({
        message: buildFillPrompt({ templateHtml, record }),
        sessionId: `fillframe-record-${id}-${Date.now()}`,
        documentHtml: templateHtml,
      });

      const responseText = result?.response ?? '';
      const filledHtml = result?.document_changes?.updated_html ?? '';
      const { gaps } = buildGapList({ filledHtml, record, responseText });
      const analysis = analyzeResult({ templateHtml, finalHtml: filledHtml, record, responseText });

      writeFileSync(
        path.join(OUT_DIR, `${id}.json`),
        `${JSON.stringify({
          id,
          sourceFile: file,
          format: parsed.format,
          recordedAt: new Date().toISOString(),
          record,
          filledHtml,
          responseText,
          gaps,
          checks: analysis.checks,
          ok: analysis.ok,
        }, null, 2)}\n`,
      );

      const flags = [];
      if (!analysis.checks.gapCoverage.ok) flags.push('GAP-COVERAGE');
      if (!analysis.checks.invention.ok) flags.push('INVENTION');
      if (analysis.checks.unresolvedConditionals.length) flags.push('UNRESOLVED-CONDITIONAL');
      if (!analysis.checks.vanishedFields.ok) flags.push('VANISHED');

      if (flags.length) {
        failures += 1;
        console.log(`recorded  [!] ${flags.join(' ')}`);
      } else {
        console.log(`recorded  ${gaps.length} gap(s)`);
      }
    } catch (err) {
      failures += 1;
      console.log(`FAILED: ${err.message}`);
    }
  }

  const meter = sd.getMeter();
  console.log('\n--------------------------------------------------');
  console.log(`operations remaining : ${meter.remaining ?? 'unknown'} / ${meter.limit ?? 'unknown'}`);
  console.log(`spent by this run    : ${meter.spentThisProcess}`);
  console.log('--------------------------------------------------');
  console.log(`\nFixtures written to ${path.relative(process.cwd(), OUT_DIR)}`);
  console.log('Now run:  npm test   (offline from here on, 0 operations)\n');

  if (failures) {
    console.log(`${failures} record(s) came back with problems -- see the flags above.`);
    console.log('The fixtures are still written, so `npm test` will now show exactly what failed.\n');
  }
}

main().catch((err) => {
  console.error('\nRecording crashed:', err.message);
  process.exit(1);
});
