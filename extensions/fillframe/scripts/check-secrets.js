/**
 * Secret scanner -- run before every commit.
 *
 *   npm run check:secrets           scan what is STAGED (git diff --cached)
 *   npm run check:secrets -- --all  scan every tracked + untracked file
 *
 * Exits non-zero if anything that looks like a live credential is found, so it
 * can be wired into a pre-commit hook or CI.
 *
 * The design bias is deliberate: it would rather stop a clean commit than let a
 * key through. A false positive costs ten seconds. A real key in public git
 * history costs a rotation and a bad afternoon -- and deleting the file later
 * does not help, because the value stays in the history forever.
 *
 * It also refuses to "pass" without having read anything: scanning zero files
 * reports FAILED, not CLEAN. A security check that silently no-ops is worse
 * than no check at all, because it manufactures confidence.
 */

import { execSync } from 'node:child_process';
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import path from 'node:path';

const NUL = String.fromCharCode(0);

const RULES = [
  { name: 'SuperDocs API key', re: /\bsk_[0-9a-f]{32}\b/gi },
  { name: 'generic sk_-style key', re: /\bsk_[A-Za-z0-9]{20,}\b/g },
  { name: 'AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { name: 'Bearer token literal', re: /Bearer\s+[A-Za-z0-9_\-.]{24,}/g },
  {
    name: 'assigned secret literal',
    re: /\b(?:api[_-]?key|apikey|secret|password|passwd|token|credential)\s*[:=]\s*["'][^"'\s]{16,}["']/gi,
  },
];

/** Obvious placeholders, not real credentials. */
const PLACEHOLDER = /your[_-]?key|your[_-]?api|xxx+|<[^>]+>|example|placeholder|dummy|changeme|redacted|1234567890abcdef|\.\.\./i;

/** Files whose whole job is to describe credential shapes. */
const ALLOWED = [/(^|\/)\.env\.example$/, /(^|\/)scripts\/check-secrets\.js$/, /(^|\/)docs\/SUPERDOCS-API\.md$/];

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|docx?|xlsx?|zip|woff2?|ttf|eot|mp4|node|lock)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.tmp', 'dist', 'build', 'coverage']);

const argv = process.argv.slice(2);
const SCAN_ALL = argv.includes('--all');

function inGitRepo() {
  try {
    execSync('git rev-parse --is-inside-work-tree', { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function filesToScan() {
  if (!inGitRepo()) {
    return { files: walk('.'), mode: 'working tree (not a git repo)' };
  }

  // git reports paths relative to the REPOSITORY ROOT, but this script runs
  // from extensions/fillframe. Resolving against cwd made existsSync() fail on
  // 60 of 61 files, and the scan cheerfully reported CLEAN after reading one.
  // Always anchor git's output to the toplevel.
  const root = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
  const anchor = (list) => list.split(/\r?\n/).filter(Boolean).map((f) => path.resolve(root, f));

  if (SCAN_ALL) {
    return {
      files: anchor(execSync('git ls-files --cached --others --exclude-standard', { encoding: 'utf8' })),
      mode: 'all tracked + untracked',
    };
  }
  return {
    files: anchor(execSync('git diff --cached --name-only --diff-filter=ACM', { encoding: 'utf8' })),
    mode: 'staged',
  };
}

function walk(dir, acc = []) {
  let entries = [];
  try { entries = readdirSync(dir); } catch { return acc; }

  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, acc);
    else acc.push(full.replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  return acc;
}

function scan() {
  const { files, mode } = filesToScan();
  const findings = [];
  let scanned = 0;
  let skipped = 0;

  for (const file of files) {
    if (BINARY_EXT.test(file) || !existsSync(file) || ALLOWED.some((re) => re.test(file))) {
      skipped += 1;
      continue;
    }

    let text;
    try { text = readFileSync(file, 'utf8'); } catch { skipped += 1; continue; }
    if (text.includes(NUL)) { skipped += 1; continue; } // binary content

    scanned += 1;
    const lines = text.split(/\r?\n/);

    for (const rule of RULES) {
      lines.forEach((line, i) => {
        rule.re.lastIndex = 0;
        const matches = line.match(rule.re);
        if (!matches) return;
        for (const match of matches) {
          if (PLACEHOLDER.test(match)) continue;
          findings.push({ file, line: i + 1, rule: rule.name, sample: redact(match) });
        }
      });
    }
  }

  return { findings, scanned, skipped, mode, considered: files.length };
}

/** Never print a real secret -- that just moves it into another log. */
function redact(match) {
  const s = String(match);
  if (s.length <= 12) return `${s.slice(0, 3)}... (${s.length} chars)`;
  return `${s.slice(0, 6)}...${s.slice(-2)} (${s.length} chars)`;
}

/* ------------------------------------------------------------------ */

console.log('\nSecret scan');
console.log('===========\n');

const { findings, scanned, skipped, mode, considered } = scan();

console.log(`  mode          : ${mode}`);
console.log(`  files scanned : ${scanned}  (${skipped} skipped as binary/allowed)`);

if (considered === 0 && mode === 'staged') {
  console.log('\n  Nothing is staged, so nothing was checked.');
  console.log('  Stage your changes first, or run:  npm run check:secrets -- --all\n');
  process.exit(1);
}

if (scanned === 0) {
  console.log('\n  FAILED: zero files were actually read, so this proves nothing.');
  console.log('  Refusing to report CLEAN on an empty scan.\n');
  process.exit(1);
}

// A scan that quietly skipped most of what it was handed is barely better than
// an empty one. This exact case bit once already: git emits repo-root-relative
// paths, the script ran from a subfolder, and 60 of 61 files silently failed
// existsSync() while the run still reported CLEAN.
if (considered > 4 && scanned < considered * 0.5 && skipped > scanned) {
  console.log(`\n  FAILED: only ${scanned} of ${considered} candidate files were read.`);
  console.log('  That is too many skips to trust the result. Likely a path-resolution');
  console.log('  problem rather than genuinely binary files. Refusing to report CLEAN.\n');
  process.exit(1);
}

if (findings.length === 0) {
  console.log('  result        : CLEAN -- nothing that looks like a credential\n');
  process.exit(0);
}

console.log(`  result        : ${findings.length} POSSIBLE SECRET(S) FOUND\n`);
for (const f of findings) {
  console.log(`    ${f.file}:${f.line}`);
  console.log(`      ${f.rule}: ${f.sample}`);
}
console.log('\n  DO NOT COMMIT. Move the value into .env (which is gitignored) and');
console.log('  read it via process.env, then run this again.\n');
process.exit(1);
