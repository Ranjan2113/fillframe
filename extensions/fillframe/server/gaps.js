/**
 * The gap list.
 *
 * FillFrame's one real promise is: a field the record does not answer is never
 * invented -- it is reported. This module makes that promise structural rather
 * than aspirational, by building the list from TWO independent sources:
 *
 *   1. What the model said     -- the `gaps` array in its JSON reply.
 *   2. What the output shows   -- a deterministic re-scan of the filled HTML
 *                                 for placeholders that are still standing.
 *
 * Source 2 is the one that matters. It needs no cooperation from the model: if
 * the model returns malformed JSON, no JSON, or simply forgets to mention a
 * field it failed to fill, the scan still finds the surviving placeholder and
 * the gap still appears. The model can only ever ADD detail to the list, never
 * remove an entry from it.
 */

import { findPlaceholders, canonicalizeField } from './placeholders.js';

export const GAP_KINDS = {
  UNANSWERED: 'unanswered_by_record',
  UNFILLED: 'fillable_but_unfilled',
  MODEL_REPORTED: 'model_reported',
};

/**
 * Pull the model's structured reply out of its prose.
 * Tolerant by design: a malformed reply degrades to `null`, never throws.
 * @returns {{filled_html?: string, gaps?: Array}|null}
 */
export function extractModelPayload(responseText) {
  if (!responseText || typeof responseText !== 'string') return null;

  // Preferred: a fenced ```json block. Take the LAST one -- if the model
  // restated the schema before answering, the answer is the later block.
  const fenced = [...responseText.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n?```/gi)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    const parsed = tryParse(fenced[i][1]);
    if (parsed && typeof parsed === 'object') return parsed;
  }

  // Fallback: the largest balanced {...} span that parses.
  const start = responseText.indexOf('{');
  const end = responseText.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const parsed = tryParse(responseText.slice(start, end + 1));
    if (parsed && typeof parsed === 'object') return parsed;
  }

  return null;
}

function tryParse(text) {
  try {
    return JSON.parse(String(text).trim());
  } catch {
    return null;
  }
}

/** Normalize whatever shape the model used for its gap entries. */
export function normalizeModelGaps(payload) {
  const raw = payload?.gaps;
  if (!Array.isArray(raw)) return [];

  const out = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const field = canonicalizeField(entry);
      if (field) out.push({ field, reason: 'Reported unfilled by the model.', kind: GAP_KINDS.MODEL_REPORTED });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    const field = canonicalizeField(entry.field ?? entry.name ?? entry.key);
    if (!field) continue;
    out.push({
      field,
      reason: String(entry.reason ?? entry.why ?? 'Reported unfilled by the model.').trim(),
      kind: GAP_KINDS.MODEL_REPORTED,
    });
  }
  return out;
}

/**
 * The guarantee: every placeholder still present in the output is a gap,
 * whether or not the model mentioned it.
 */
export function scanOutputGaps(filledHtml, record = {}) {
  const surviving = findPlaceholders(filledHtml);
  const out = [];
  let blankCounter = 0;

  for (const p of surviving) {
    if (p.field === null) {
      blankCounter += 1;
      out.push({
        field: `unnamed_blank_${blankCounter}`,
        reason: `A blank (${p.raw.length} underscores) was left unfilled. Blanks carry no field name, so no record value could be matched to it with confidence.`,
        kind: GAP_KINDS.UNANSWERED,
        context: p.context,
        placeholder: p.raw,
      });
      continue;
    }

    const answered = Object.prototype.hasOwnProperty.call(record, p.field);
    out.push({
      field: p.field,
      reason: answered
        ? `The record HAS a value for this field, but the placeholder was not replaced. This is a fill failure, not a missing value -- re-run, or fill it by hand.`
        : `The record does not answer this field, so it was deliberately left blank rather than guessed.`,
      kind: answered ? GAP_KINDS.UNFILLED : GAP_KINDS.UNANSWERED,
      context: p.context,
      placeholder: p.raw,
    });
  }

  return out;
}

/**
 * Build the final gap list from both sources.
 *
 * The deterministic scan wins on any field the two disagree about: it is
 * evidence from the actual output, whereas the model's list is a claim about it.
 *
 * @returns {{gaps: Array, stats: {fromScan:number, fromModel:number, total:number, modelPayloadParsed:boolean}}}
 */
export function buildGapList({ filledHtml, record = {}, responseText = '' }) {
  const payload = extractModelPayload(responseText);
  const modelGaps = normalizeModelGaps(payload);
  const scanGaps = scanOutputGaps(filledHtml, record);

  const byField = new Map();

  // Scan first, so it owns the entry for any field both sources mention.
  for (const gap of scanGaps) byField.set(gap.field, gap);

  // The model may ENRICH a gap the scan found. It may never create one.
  //
  // The scan sees every placeholder still standing in the output. If a field's
  // placeholder is gone, it was either filled or removed with the losing branch
  // of a conditional -- neither is a gap. So a gap the model reports and the
  // scan does not see is, without exception, wrong. Live runs produced two
  // kinds of exactly that:
  //
  //   - "governing_law", on a document where the conditional had correctly
  //     resolved to its false branch and the text reads properly. Rule (b) says
  //     that is a finished document, not a hole.
  //   - "underscore_blank", naming the same signature blank the scan had
  //     already listed as "unnamed_blank_1" -- one hole, two entries.
  //
  // The genuinely dangerous case -- a field deleted without being filled, so no
  // placeholder survives to be scanned -- is not silently dropped here. It is
  // caught by detectVanishedFields(), which reports it as a failed check rather
  // than as a routine gap.
  for (const gap of modelGaps) {
    const existing = byField.get(gap.field);
    if (!existing) continue;
    if (gap.reason && gap.reason !== existing.reason) existing.modelReason = gap.reason;
  }

  const gaps = [...byField.values()].sort((a, b) => {
    // Fill failures are more urgent than genuinely-absent values.
    if (a.kind !== b.kind) {
      const rank = { [GAP_KINDS.UNFILLED]: 0, [GAP_KINDS.UNANSWERED]: 1, [GAP_KINDS.MODEL_REPORTED]: 2 };
      return (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3);
    }
    return a.field.localeCompare(b.field);
  });

  return {
    gaps,
    stats: {
      fromScan: scanGaps.length,
      fromModel: modelGaps.length,
      total: gaps.length,
      modelPayloadParsed: payload !== null,
    },
  };
}

/**
 * The acceptance check, as a reusable function rather than only a test:
 * every placeholder surviving in the output must have a gap entry.
 *
 * @returns {{ok: boolean, missing: Array<{field: string|null, raw: string}>}}
 */
export function verifyGapCoverage(filledHtml, gaps) {
  const covered = new Set((gaps ?? []).map((g) => g.field));
  const surviving = findPlaceholders(filledHtml);
  const missing = [];
  let blankCounter = 0;

  for (const p of surviving) {
    const field = p.field === null ? `unnamed_blank_${(blankCounter += 1)}` : p.field;
    if (!covered.has(field)) missing.push({ field, raw: p.raw, context: p.context });
  }

  return { ok: missing.length === 0, missing };
}
