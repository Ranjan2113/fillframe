/**
 * Live smoke test -- run this the moment your API key is in .env.
 *
 * Everything else in this project was written and tested without a key, which
 * means the SuperDocs integration itself has never executed. This is the first
 * point where the request and response shapes in docs/SUPERDOCS-API.md meet the
 * real API. If something in those notes is wrong, it fails here rather than in
 * front of Word.
 *
 * Cost: about 2 operations.
 *
 *   npm run smoke
 */

import { config, isKeyConfigured } from '../server/config.js';
import * as sd from '../server/superdocs.js';
import { buildFillPrompt } from '../server/prompt.js';
import { analyzeResult } from '../server/fill.js';

const TEMPLATE = [
  '<h1 style="font-family:Georgia">Smoke Test</h1>',
  '<p class="a">Client: {{client_name}}</p>',
  '<p class="b">Fee: {{fee_rate}}</p>',
  '<p class="c">{{#if governing_law}}Governed by {{governing_law}}.{{else}}Law to be agreed.{{/if}}</p>',
].join('\n');

// fee_rate is deliberately absent: a correct run leaves it and reports a gap.
const RECORD = { client_name: 'Smoke Test Ltd' };

const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => console.log(`  FAIL  ${m}`);

let failures = 0;
const check = (ok, message) => { if (ok) pass(message); else { fail(message); failures += 1; } };

async function main() {
  console.log('\nFillFrame smoke test');
  console.log('====================\n');

  console.log(`base URL   : ${config.baseUrl}`);
  console.log(`fill mode  : ${config.fillMode}`);
  console.log(`model tier : ${config.modelTier}\n`);

  /* -- 1. key present -------------------------------------------------- */
  if (!isKeyConfigured()) {
    fail('SUPERDOCS_API_KEY is not set.');
    console.log('\n  Copy .env.example to .env and paste your key in.');
    console.log('  Get one free at https://use.superdocs.app\n');
    process.exit(1);
  }
  pass('SUPERDOCS_API_KEY is set');

  /* -- 2. auth, for free ----------------------------------------------- */
  console.log('\n[1/4] Verifying the key (GET /v1/sessions, costs 0 operations)');
  try {
    const sessions = await sd.listSessions();
    check(sessions !== null, 'key accepted by the API');
  } catch (err) {
    fail(`key rejected: ${err.message}`);
    console.log('\n  A 401 here means the key is wrong or revoked.\n');
    process.exit(1);
  }

  /* -- 3. a real edit --------------------------------------------------- */
  console.log('\n[2/4] Round-tripping a document edit (POST /v1/chat, ~1 operation)');
  let filledHtml = null;
  let responseText = '';
  try {
    const result = await sd.chat({
      message: buildFillPrompt({ templateHtml: TEMPLATE, record: RECORD }),
      sessionId: `fillframe-smoke-${Date.now()}`,
      documentHtml: TEMPLATE,
    });

    responseText = result?.response ?? '';
    filledHtml = result?.document_changes?.updated_html ?? null;

    check(Boolean(responseText), 'response text returned');
    check(Boolean(filledHtml), 'document_changes.updated_html returned');
    check(Boolean(result?.usage), 'usage block present (this is how quota is read)');
  } catch (err) {
    fail(`chat failed: ${err.message}`);
    failures += 1;
  }

  /* -- 4. the guarantees, on real output -------------------------------- */
  if (filledHtml) {
    console.log('\n[3/4] Checking the guarantees against real model output');
    const analysis = analyzeResult({ templateHtml: TEMPLATE, finalHtml: filledHtml, record: RECORD, responseText });

    check(analysis.checks.gapCoverage.ok, 'every surviving placeholder has a gap entry');
    check(analysis.checks.invention.ok,
      `no invented content${analysis.checks.invention.ok ? '' : ` (flagged: ${analysis.checks.invention.suspicious.map((s) => s.token).join(', ')})`}`);
    check(analysis.checks.unresolvedConditionals.length === 0, 'the conditional was resolved (no markers left)');
    check(analysis.gaps.some((g) => g.field === 'fee_rate'), 'the unanswered field "fee_rate" was reported as a gap');
    check(!/Governed by/i.test(filledHtml), 'the FALSE branch was taken for the absent governing_law');

    console.log(`\n  gaps reported: ${analysis.gaps.map((g) => g.field).join(', ') || '(none)'}`);
    console.log(`  model returned parseable JSON: ${analysis.stats.modelPayloadParsed}`);
  }

  /* -- 5. export -------------------------------------------------------- */
  console.log('\n[4/4] Exporting to .docx (POST /v1/documents/export, free)');
  try {
    const exported = await sd.exportDocument({ html: filledHtml ?? TEMPLATE, format: 'docx', options: { filename: 'smoke.docx' } });
    check(exported.buffer.length > 0, `docx produced (${Math.round(exported.buffer.length / 1024)} KB)`);
    check(exported.buffer.subarray(0, 2).toString('binary') === 'PK', 'output really is a zip/docx (PK header)');
    if (exported.warnings.length) console.log(`  note: ${exported.warnings.length} non-fatal export warning(s)`);
  } catch (err) {
    fail(`export failed: ${err.message}`);
    failures += 1;
  }

  /* -- summary ---------------------------------------------------------- */
  const meter = sd.getMeter();
  console.log('\n--------------------------------------------------');
  console.log(`operations remaining : ${meter.remaining ?? 'unknown'} / ${meter.limit ?? 'unknown'}`);
  console.log(`spent by this run    : ${meter.spentThisProcess}`);
  console.log(`tier                 : ${meter.tier ?? 'unknown'}`);
  console.log('--------------------------------------------------');

  if (failures) {
    console.log(`\n${failures} check(s) FAILED. Do not proceed until these pass.\n`);
    process.exit(1);
  }
  console.log('\nAll checks passed. Next: npm run test:record\n');
}

main().catch((err) => {
  console.error('\nSmoke test crashed:', err.message);
  process.exit(1);
});
