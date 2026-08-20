/**
 * Set up shared-folder sideloading for Word desktop.
 *
 * Why not `office-addin-debugging start`? Its current flow can try to
 * authenticate against a Microsoft 365 account. This machine runs Office Home
 * & Student 2021 -- a perpetual licence with no M365 subscription -- so that
 * path can stall on a sign-in that will never succeed.
 *
 * The shared-folder catalog is the route that always works on perpetual Office,
 * costs nothing, and needs no account at all.
 *
 *   npm run sideload
 */

import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const MANIFEST = path.join(ROOT, 'manifest.xml');
const CATALOG = path.join(os.homedir(), 'FillFrame-AddIn-Catalog');

function main() {
  if (!existsSync(MANIFEST)) {
    console.error(`\nmanifest.xml not found at ${MANIFEST}\n`);
    process.exit(1);
  }

  mkdirSync(CATALOG, { recursive: true });
  copyFileSync(MANIFEST, path.join(CATALOG, 'manifest.xml'));

  const bar = '='.repeat(64);
  console.log(`\n${bar}`);
  console.log('  FillFrame -- sideload into Word desktop');
  console.log(bar);

  console.log(`\n  Catalog folder (manifest copied here):\n\n      ${CATALOG}\n`);

  console.log('  Do this once in Word:\n');
  console.log('   1. Make sure the server is running:   npm run dev');
  console.log('   2. Open Word.');
  console.log('   3. File > Options > Trust Center > Trust Center Settings...');
  console.log('   4. Trusted Add-in Catalogs.');
  console.log(`   5. Paste this into "Catalog Url" and click Add catalog:\n`);
  console.log(`          ${CATALOG}\n`);
  console.log('   6. Tick "Show in Menu" next to it, then OK, OK.');
  console.log('   7. Restart Word (required -- the catalog is read at startup).');
  console.log('   8. Insert > My Add-ins > SHARED FOLDER tab > FillFrame > Add.\n');

  console.log('  After that, the FillFrame button lives on the Home tab.\n');

  console.log('  First run only: trust the local HTTPS certificate, or the pane\n  loads blank --\n');
  console.log('      npx office-addin-dev-certs install\n');

  console.log(`${bar}`);
  console.log('  If the pane is blank: open https://localhost:3000/pane/taskpane.html');
  console.log('  in Edge first and accept the certificate, then reopen the pane.');
  console.log(`${bar}\n`);
}

main();
