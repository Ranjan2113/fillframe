/**
 * The invention guard.
 *
 * Rule (c) of the fill prompt says "never invent a value". A prompt is a
 * request, not a guarantee, so this checks the output instead of trusting it.
 *
 * The idea: filling is a closed operation. Every word that appears in the
 * filled document must have come from one of exactly two places --
 *
 *   1. the template (boilerplate, headings, the surviving conditional branch), or
 *   2. a value in the record.
 *
 * A word in the output that is in neither did not come from anywhere legitimate.
 * That is the signature of a hallucinated value, and it is what this finds.
 */

import { htmlToText } from './placeholders.js';

/**
 * Function words the model may legitimately move around while filling a
 * sentence. Flagging these produces noise without catching invented VALUES,
 * which are the thing that actually matters.
 */
const FUNCTION_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for',
  'with', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'this',
  'that', 'these', 'those', 'it', 'its', 'shall', 'will', 'may', 'not', 'no',
  'if', 'then', 'else', 'any', 'all', 'each', 'per', 'via', 'up', 'out',
]);

/** Split text into comparable tokens: words, numbers, and money/date fragments. */
export function tokenize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .split(/[^a-z0-9$£€%.,/'-]+/)
    .map((t) => t.replace(/^[.,'-]+|[.,'-]+$/g, ''))
    .filter((t) => t.length >= 2);
}

/**
 * Check a filled document for content that came from neither the template nor
 * the record.
 *
 * @param {object} args
 * @param {string} args.templateHtml
 * @param {string} args.filledHtml
 * @param {Object} args.record
 * @param {Array}  [args.gaps]
 * @returns {{ok: boolean, suspicious: Array<{token: string, context: string}>, checked: number}}
 */
export function detectInventedContent({ templateHtml, filledHtml, record = {}, gaps = [] }) {
  const templateText = htmlToText(templateHtml);
  const filledText = htmlToText(filledHtml);

  const allowed = new Set();
  for (const token of tokenize(templateText)) allowed.add(token);
  for (const value of Object.values(record)) {
    for (const token of tokenize(value)) allowed.add(token);
  }
  // Field names themselves are legitimate output (a gap list may echo them,
  // and a surviving placeholder still contains its own name).
  for (const key of Object.keys(record)) {
    for (const token of tokenize(key.replace(/_/g, ' '))) allowed.add(token);
  }
  for (const gap of gaps) {
    for (const token of tokenize(String(gap?.field ?? '').replace(/_/g, ' '))) allowed.add(token);
  }

  const filledTokens = tokenize(filledText);
  const suspicious = [];
  const seen = new Set();

  filledTokens.forEach((token, i) => {
    if (allowed.has(token)) return;
    if (FUNCTION_WORDS.has(token)) return;
    if (seen.has(token)) return;

    // A token that is a substring of an allowed one is a reformatting, not an
    // invention: "15" out of "2026-01-15", "1,500" out of "1500".
    if (isDerivable(token, allowed)) return;

    seen.add(token);
    suspicious.push({
      token,
      context: filledTokens.slice(Math.max(0, i - 6), i + 7).join(' '),
    });
  });

  return { ok: suspicious.length === 0, suspicious, checked: filledTokens.length };
}

/**
 * Is this token a fragment or reformatting of something we already allow?
 * Digits are compared with separators stripped so "1,500.00" matches "1500".
 */
function isDerivable(token, allowed) {
  const bare = token.replace(/[.,$£€%/'-]/g, '');
  if (bare.length < 2) return true;
  if (allowed.has(bare)) return true;

  for (const candidate of allowed) {
    if (candidate.length < 2) continue;
    if (candidate.includes(token) || token.includes(candidate)) return true;

    const candidateBare = candidate.replace(/[.,$£€%/'-]/g, '');
    if (candidateBare.length >= 2 && (candidateBare.includes(bare) || bare.includes(candidateBare))) return true;
  }
  return false;
}

/**
 * A stricter, field-level check: for every field the record does NOT answer,
 * the output must either still show the placeholder or list the field as a gap.
 * A field that quietly disappeared from both is the worst possible outcome --
 * it means something was written there and nobody was told.
 *
 * @returns {{ok: boolean, vanished: string[]}}
 */
export function detectVanishedFields({ templateFields = [], record = {}, gaps = [], filledHtml = '' }) {
  const gapFields = new Set(gaps.map((g) => g.field));
  const filledText = htmlToText(filledHtml);
  const vanished = [];

  for (const field of templateFields) {
    if (Object.prototype.hasOwnProperty.call(record, field)) continue; // answered, fine
    if (gapFields.has(field)) continue; // reported, fine

    // Not answered and not reported: the placeholder had better still be there.
    const stillVisible = filledText.includes(field);
    if (!stillVisible) vanished.push(field);
  }

  return { ok: vanished.length === 0, vanished };
}
