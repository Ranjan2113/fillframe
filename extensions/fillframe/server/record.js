/**
 * Record input: auto-detect the paste format and normalize it to a flat record.
 *
 * Three shapes are supported, tried in order (first match wins):
 *   1. JSON      -- parses to an object
 *   2. CSV row   -- exactly two lines, header line + value line, same arity
 *   3. free text -- anything else; needs an extraction pass through SuperDocs
 *
 * A value that is absent must STAY absent. Empty strings, nulls and whitespace
 * are dropped rather than carried through as "", because a blank value would
 * let the filler write an empty string into the document instead of reporting
 * the field as a gap. That distinction is the whole product.
 */

import { canonicalizeField } from './placeholders.js';

/** @typedef {{format:'json'|'csv'|'freetext', record:Object, warnings:string[], needsExtraction:boolean}} ParsedRecord */

/**
 * Decide which of the three input shapes this paste is, without parsing it.
 * @returns {'json'|'csv'|'freetext'}
 */
export function detectFormat(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return 'freetext';

  if (looksLikeJson(text)) return 'json';
  if (looksLikeCsvRow(text)) return 'csv';
  return 'freetext';
}

function looksLikeJson(text) {
  if (!/^[[{]/.test(text)) return false;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

function looksLikeCsvRow(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length !== 2) return false;

  const header = splitCsvLine(lines[0]);
  const values = splitCsvLine(lines[1]);
  if (header.length !== values.length || header.length < 2) return false;

  // A header row should read like field names, not like data. If every cell in
  // line 1 parses as a number or a date, this is two rows of data, not a header.
  const headerish = header.filter((h) => h.trim() !== '' && !isNumeric(h) && !isDateish(h));
  return headerish.length === header.length;
}

const isNumeric = (s) => /^-?[\d,]+(\.\d+)?$/.test(String(s).trim());
const isDateish = (s) => /^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}$/.test(String(s).trim());

/**
 * Split one CSV line, honouring quoted fields, embedded commas and "" escapes.
 * Hand-rolled rather than pulled from a library: one line of CSV is a small
 * enough problem that a dependency would cost more than it saves.
 */
export function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; }
        else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/**
 * Flatten a nested object into dotted keys: {client:{name:'X'}} -> {'client.name':'X'}.
 * Arrays of scalars are joined with ", "; arrays of objects are indexed.
 */
export function flattenObject(obj, prefix = '', out = {}) {
  for (const [key, value] of Object.entries(obj ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value === null || value === undefined) continue;

    if (Array.isArray(value)) {
      if (value.every((v) => v === null || typeof v !== 'object')) {
        const joined = value.filter((v) => v !== null && v !== undefined).join(', ');
        if (joined !== '') out[path] = joined;
      } else {
        value.forEach((v, i) => {
          if (v && typeof v === 'object') flattenObject(v, `${path}.${i}`, out);
          else if (v !== null && v !== undefined && String(v) !== '') out[`${path}.${i}`] = String(v);
        });
      }
    } else if (typeof value === 'object') {
      flattenObject(value, path, out);
    } else {
      out[path] = value;
    }
  }
  return out;
}

/**
 * Canonicalize keys and drop values that carry no information.
 * @returns {{record: Object, dropped: string[]}}
 */
export function normalizeRecord(flat) {
  const record = {};
  const dropped = [];

  for (const [key, value] of Object.entries(flat ?? {})) {
    const canonical = canonicalizeField(key);
    if (!canonical) continue;

    const str = typeof value === 'boolean' ? String(value) : String(value ?? '').trim();
    if (str === '' || /^(null|undefined|n\/a|na|none|-)$/i.test(str)) {
      dropped.push(canonical);
      continue;
    }
    record[canonical] = str;
  }

  // A nested paste like {"client":{"name":"X"}} flattens to "client.name", but
  // the template almost certainly says {{client_name}}. Register the underscore
  // form as an alias so a perfectly good value is not reported as a gap purely
  // because of how the JSON happened to be shaped. Never overwrite a key the
  // record stated explicitly.
  for (const [key, value] of Object.entries({ ...record })) {
    if (!key.includes('.')) continue;
    const alias = key.replace(/\./g, '_');
    if (!Object.prototype.hasOwnProperty.call(record, alias)) record[alias] = value;
  }

  return { record, dropped };
}

/**
 * Parse a pasted record.
 *
 * Free text cannot be parsed locally -- it needs a SuperDocs extraction pass --
 * so this returns `needsExtraction: true` and an empty record for that case.
 * The caller decides whether to spend an operation on it.
 *
 * @param {string} raw
 * @returns {ParsedRecord}
 */
export function parseRecord(raw) {
  const text = String(raw ?? '').trim();
  const format = detectFormat(text);
  const warnings = [];

  if (!text) {
    return { format: 'freetext', record: {}, warnings: ['Nothing was pasted.'], needsExtraction: false };
  }

  if (format === 'json') {
    const parsed = JSON.parse(text);
    const source = Array.isArray(parsed) ? mergeArrayOfPairs(parsed, warnings) : parsed;
    const { record, dropped } = normalizeRecord(flattenObject(source));
    if (dropped.length) {
      warnings.push(`Ignored ${dropped.length} empty field(s): ${dropped.join(', ')}. Empty is treated as absent, so these will be reported as gaps.`);
    }
    return { format, record, warnings, needsExtraction: false };
  }

  if (format === 'csv') {
    const [headerLine, valueLine] = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    const headers = splitCsvLine(headerLine);
    const values = splitCsvLine(valueLine);

    const flat = {};
    headers.forEach((h, i) => { if (h !== '') flat[h] = values[i] ?? ''; });

    const { record, dropped } = normalizeRecord(flat);
    if (dropped.length) {
      warnings.push(`Ignored ${dropped.length} empty column(s): ${dropped.join(', ')}. Empty is treated as absent, so these will be reported as gaps.`);
    }
    return { format, record, warnings, needsExtraction: false };
  }

  return {
    format: 'freetext',
    record: {},
    warnings: ['Not JSON and not a two-line CSV row, so this will be sent to SuperDocs for key/value extraction (costs 1 operation).'],
    needsExtraction: true,
  };
}

/** `[{field:'a',value:'1'}]` and `[['a','1']]` both show up in the wild. */
function mergeArrayOfPairs(arr, warnings) {
  const out = {};
  for (const item of arr) {
    if (Array.isArray(item) && item.length === 2) out[item[0]] = item[1];
    else if (item && typeof item === 'object') Object.assign(out, item);
  }
  if (Object.keys(out).length === 0) warnings.push('JSON array did not contain any key/value pairs.');
  return out;
}

/**
 * Turn a SuperDocs extraction response into a normalized record.
 *
 * Reads TWO places, for the same reason the gap list does: never depend on one
 * cooperative behaviour from the model.
 *   1. the edited document  -- the two-column table it was asked to write.
 *      This is the reliable path: document_changes.updated_html is the field
 *      the endpoint always populates.
 *   2. a fenced JSON block in the prose reply -- the older, flakier path, kept
 *      as a fallback in case a model answers that way.
 *
 * @returns {{record: Object, source: 'table'|'json'|'none', warnings: string[]}}
 */
export function recordFromExtractionResponse(response, { parseExtractionTable, extractModelPayload }) {
  const warnings = [];

  const fromTable = parseExtractionTable(response?.document_changes?.updated_html ?? '');
  if (Object.keys(fromTable).length > 0) {
    const { record, dropped } = normalizeRecord(fromTable);
    if (dropped.length) warnings.push(`Ignored ${dropped.length} empty extracted field(s): ${dropped.join(', ')}.`);
    return { record, source: 'table', warnings };
  }

  const payload = extractModelPayload(response?.response ?? '');
  const fromJson = payload?.record ?? payload ?? {};
  if (fromJson && typeof fromJson === 'object' && Object.keys(fromJson).length > 0) {
    const { record, dropped } = normalizeRecord(fromJson);
    if (dropped.length) warnings.push(`Ignored ${dropped.length} empty extracted field(s): ${dropped.join(', ')}.`);
    return { record, source: 'json', warnings };
  }

  warnings.push('No fields could be extracted from this text. Paste JSON or a two-line CSV row instead, or add the missing details to the text.');
  return { record: {}, source: 'none', warnings };
}

/**
 * Merge a record extracted from free text with anything already known.
 * Explicit values always win over extracted ones.
 */
export function mergeRecords(base, extracted) {
  const { record } = normalizeRecord({ ...extracted, ...base });
  return record;
}
