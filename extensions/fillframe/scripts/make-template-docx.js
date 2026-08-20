/**
 * Turn the fixture template into a real .docx you can open in Word.
 *
 * You need an actual Word document to test the add-in end to end, and the
 * fixture template is HTML. Export is free, so this costs nothing.
 *
 *   npm run make:template
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isKeyConfigured } from '../server/config.js';
import * as sd from '../server/superdocs.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(ROOT, '.tmp');

async function main() {
  if (!isKeyConfigured()) {
    console.log('\nSUPERDOCS_API_KEY is not set. Copy .env.example to .env first.\n');
    process.exit(1);
  }

  const html = readFileSync(path.join(ROOT, 'tests', 'fixtures', 'template.html'), 'utf8');

  console.log('\nExporting the fixture template to .docx (free operation)...');
  const exported = await sd.exportDocument({
    html,
    format: 'docx',
    options: { filename: 'engagement-letter-template', paper_size: 'A4', margins: 'normal' },
  });

  mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, 'engagement-letter-template.docx');
  writeFileSync(out, exported.buffer);

  console.log(`\n  wrote ${path.relative(process.cwd(), out)}  (${Math.round(exported.buffer.length / 1024)} KB)`);
  if (exported.warnings.length) {
    console.log(`  ${exported.warnings.length} non-fatal export warning(s):`);
    for (const w of exported.warnings) console.log(`    - ${typeof w === 'string' ? w : JSON.stringify(w)}`);
  }

  console.log('\nOpen it in Word, then use the FillFrame pane to fill it.');
  console.log('Fields in this template:');
  console.log('  client_name, client_address, matter_ref, practice_area, attorney_name,');
  console.log('  engagement_date, fee_rate, retainer_amount (conditional), governing_law (conditional)\n');
}

main().catch((err) => {
  console.error('\nExport failed:', err.message);
  process.exit(1);
});
