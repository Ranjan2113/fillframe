/**
 * Configuration. The API key is read here and nowhere else in the process,
 * and is never sent to the task pane.
 */

import 'dotenv/config';

const int = (value, fallback) => {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * Read the key tolerantly.
 *
 * The two things people actually do wrong when pasting into a .env file are
 * wrapping the value in quotes (habit from JSON/shell) and leaving a trailing
 * space. Both produce a 401 from the API, which sends you looking at your
 * account rather than at the line you just typed. Strip them here instead.
 */
function readApiKey() {
  const raw = (process.env.SUPERDOCS_API_KEY ?? '').trim();
  return raw.replace(/^['"]|['"]$/g, '').trim();
}

/** Values that mean "nobody has pasted a key yet". */
const PLACEHOLDERS = new Set([
  '', 'sk_your_api_key', 'sk_yourapikey', 'paste_your_key_here',
  'your_api_key', 'your-api-key', 'yourkeyhere', 'todo', 'changeme',
]);

export const config = {
  apiKey: readApiKey(),
  baseUrl: (process.env.SUPERDOCS_BASE_URL ?? 'https://api.superdocs.app').replace(/\/+$/, ''),
  port: int(process.env.PORT, 3000),

  /** 'async' uses SuperDocs' native review-before-apply. 'sync' is the escape hatch. */
  fillMode: (process.env.FILL_MODE ?? 'async').toLowerCase() === 'sync' ? 'sync' : 'async',

  modelTier: process.env.SUPERDOCS_MODEL_TIER ?? 'pro',
  thinkingDepth: process.env.SUPERDOCS_THINKING_DEPTH ?? 'deep',

  /** Cost guardrails -- see README. */
  opsFloor: int(process.env.OPS_FLOOR, 50),
  opsBudget: int(process.env.OPS_BUDGET, 200),

  /** How long to keep polling an async job before giving up. */
  pollTimeoutMs: int(process.env.POLL_TIMEOUT_MS, 300000),
  pollIntervalMs: int(process.env.POLL_INTERVAL_MS, 2000),
};

/**
 * Why the key is unusable, or null if it looks fine.
 * Format is checked locally so an obvious typo is caught before it becomes a
 * 401 that looks like an account problem.
 */
export function describeKeyProblem(key = config.apiKey) {
  if (PLACEHOLDERS.has(key.toLowerCase())) {
    return 'No SUPERDOCS_API_KEY yet. Open .env and paste your key on the "SUPERDOCS_API_KEY=" line.';
  }
  if (!key.startsWith('sk_')) {
    return `SUPERDOCS_API_KEY does not start with "sk_" (it starts with "${key.slice(0, 4)}..."). Check you copied the whole key.`;
  }
  if (key.length < 20) {
    return `SUPERDOCS_API_KEY looks truncated (${key.length} characters). A full key is "sk_" plus 32 hex characters.`;
  }
  if (/\s/.test(key)) {
    return 'SUPERDOCS_API_KEY contains a space, so it was probably pasted with a line break. Put it on one line.';
  }
  return null;
}

export function assertApiKey() {
  const problem = describeKeyProblem();
  if (problem) {
    throw Object.assign(
      new Error(`${problem}\nGet a key free at https://use.superdocs.app (free tier = 500 operations/month).`),
      { status: 500, code: 'NO_API_KEY' },
    );
  }
}

export const isKeyConfigured = () => describeKeyProblem() === null;
