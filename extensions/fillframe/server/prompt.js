/**
 * Instruction building.
 *
 * The document itself travels in `document_html`, so these messages carry only
 * the record and the rules. Both prompts are written to make the safe outcome
 * (report a gap) easier for the model than the unsafe one (invent a value).
 */

import { parse } from 'node-html-parser';
import { findPlaceholders, findConditionals, decodeEntities } from './placeholders.js';

/**
 * The fill instruction.
 *
 * Rules a-d map one-to-one onto the spec: fill what is matchable, resolve every
 * conditional on the correct branch, never invent, preserve styling exactly.
 */
export function buildFillPrompt({ templateHtml, record }) {
  const placeholders = findPlaceholders(templateHtml);
  const conditionals = findConditionals(templateHtml);

  const namedFields = [...new Set(placeholders.filter((p) => p.field).map((p) => p.field))];
  const blankCount = placeholders.filter((p) => p.field === null).length;

  const recordKeys = Object.keys(record);
  const unanswered = namedFields.filter((f) => !Object.prototype.hasOwnProperty.call(record, f));

  const lines = [];

  // The opening line has to read as a plain document-editing instruction.
  //
  // SuperDocs classifies intent before it edits, and a prompt that opens with a
  // wall of rules gets rejected outright -- live runs came back with "I'm sorry,
  // I didn't quite catch what you need help with" and the document untouched,
  // for 7 of 10 records. Their playbook says to phrase edits the way you would
  // tell a colleague, around Add / Change / Rebuild. So: state the change first,
  // in their vocabulary, and let the rules follow as qualifications.
  lines.push('Change this document: replace each placeholder with the matching value from the record below, and delete the placeholder markers as you go.');
  lines.push('');
  lines.push('Rewrite the whole document in place. Keep every heading, table, style and');
  lines.push('attribute exactly as it is -- only the placeholder text changes.');
  lines.push('');
  lines.push('RECORD (the only source of truth for values):');
  lines.push('```json');
  lines.push(JSON.stringify(record, null, 2));
  lines.push('```');
  lines.push('');

  lines.push('PLACEHOLDER SYNTAX used in this template:');
  lines.push('  {{field}}  {field}  [[field]]  [FIELD]  <<field>>  and runs of 4+ underscores');
  lines.push('  Conditionals: {{#if field}}...{{else}}...{{/if}}, {{#unless field}}...{{/unless}}, [IF field]...[END IF]');
  lines.push('');

  if (namedFields.length) {
    lines.push(`FIELDS PRESENT IN THE TEMPLATE (${namedFields.length}): ${namedFields.join(', ')}`);
  }
  if (recordKeys.length) {
    lines.push(`FIELDS THE RECORD ANSWERS (${recordKeys.length}): ${recordKeys.join(', ')}`);
  }
  if (unanswered.length) {
    lines.push('');
    lines.push(`THESE FIELDS ARE NOT ANSWERED BY THE RECORD (${unanswered.length}): ${unanswered.join(', ')}`);
    lines.push('Leave each of them EXACTLY as it appears now, character for character, and list each one in "gaps".');
  }
  lines.push('');

  lines.push('RULES');
  lines.push('');
  lines.push('(a) FILL what the record answers. Match field names case-insensitively and treat');
  lines.push('    spaces, hyphens and underscores as equivalent (Client Name = client_name).');
  lines.push('    Fill names, dates, amounts, addresses and jurisdiction-specific paragraphs.');
  lines.push('    Write the value in the format the surrounding sentence expects, but never');
  lines.push('    change the value itself.');
  lines.push('');
  lines.push('(b) RESOLVE EVERY CONDITIONAL, on whichever branch is correct, and delete the');
  lines.push('    markers and the losing branch entirely.');
  lines.push('      - {{#if f}}A{{else}}B{{/if}}  -> A when the record answers f, otherwise B.');
  lines.push('      - {{#unless f}}A{{/unless}}   -> A only when the record does NOT answer f.');
  lines.push('      - [IF f]A[END IF]            -> A only when the record answers f.');
  lines.push('    A conditional whose field is absent is NOT a gap. It resolves to its false');
  lines.push('    branch, and no marker text may survive in the output.');
  if (conditionals.length) {
    lines.push('');
    lines.push('    Conditionals detected in this template:');
    for (const c of conditionals) {
      const present = Object.prototype.hasOwnProperty.call(record, c.field);
      const taken = c.negated ? !present : present;
      lines.push(`      - ${c.raw}  ->  record ${present ? 'ANSWERS' : 'does NOT answer'} "${c.field}", so take the ${taken ? 'TRUE' : 'FALSE'} branch`);
    }
  }
  lines.push('');
  lines.push('(c) NEVER INVENT A VALUE. This rule outranks every other rule here.');
  lines.push('    If the record does not answer a field, you must NOT guess it, infer it from');
  lines.push('    context, carry it over from an example, or substitute a plausible default.');
  lines.push('    Leave the placeholder byte-for-byte unchanged and add an entry to "gaps".');
  lines.push('    An unfilled placeholder is a correct answer. A guessed value is a defect.');
  if (blankCount) {
    lines.push('');
    lines.push(`    This template contains ${blankCount} underscore blank(s). A blank carries no`);
    lines.push('    field name, so fill one ONLY when an adjacent label unambiguously names a');
    lines.push('    field the record answers. Otherwise leave the underscores and report a gap.');
  }
  lines.push('');
  lines.push('(d) PRESERVE THE STYLING EXACTLY. Change text inside existing elements and');
  lines.push('    nothing else. Do not add, remove, reorder, merge, split, re-wrap or');
  lines.push('    restyle any element. Do not touch tags, classes, style attributes, table');
  lines.push('    structure, or data-* attributes. The only structural change permitted is');
  lines.push('    deleting the losing branch of a conditional, per rule (b).');
  lines.push('');

  lines.push('AFTER MAKING THE EDIT');
  lines.push('The edited document is the main deliverable. In addition, end your reply');
  lines.push('with a single fenced JSON block, exactly this shape:');
  lines.push('```json');
  lines.push('{');
  lines.push('  "filled_html": "<the complete filled document>",');
  lines.push('  "gaps": [');
  lines.push('    { "field": "field_name", "reason": "why it could not be filled" }');
  lines.push('  ]');
  lines.push('}');
  lines.push('```');
  lines.push('Every field you did not fill must appear in "gaps". If you filled everything,');
  lines.push('return an empty array. Never omit the block.');

  return lines.join('\n');
}

/**
 * The free-text extraction instruction.
 *
 * Deliberately narrow: pull out only what the text literally states. The same
 * no-inference rule applies here, one step earlier in the pipeline -- a value
 * invented at extraction time would look like a legitimate record value by the
 * time the filler sees it, and would sail past every downstream check.
 */
export function buildExtractionPrompt(freeText, templateFields = []) {
  // Ask for a DOCUMENT EDIT, not a JSON reply.
  //
  // The first version of this asked the model to answer with a fenced JSON
  // block. It frequently did not -- SuperDocs is a document editor, and a
  // request to "reply with JSON" fights what the endpoint is built to do. Live
  // runs came back with an empty record and a chatty confirmation.
  //
  // Asking it to rewrite the document as a table plays to the actual strength
  // of the API, and the result arrives in document_changes.updated_html, which
  // is the field the endpoint is guaranteed to populate.
  // Give it the template's OWN field names.
  //
  // Without this the extractor names keys after the labels in the source text --
  // an intake form saying "Client organisation:" produced `client_organisation`,
  // "Partner assigned:" produced `partner_assigned`. Every value was correct and
  // not one of them matched `client_name` / `attorney_name`, so the record and
  // the template spoke different languages.
  const vocabulary = templateFields.length
    ? templateFields
    : ['client_name', 'client_address', 'matter_ref', 'practice_area',
       'attorney_name', 'engagement_date', 'fee_rate', 'retainer_amount', 'governing_law'];

  return [
    'Change this document: replace its entire contents with a two-column table',
    'listing every fact stated in the text below.',
    '',
    'The left cell of each row MUST be one of these exact field names:',
    `    ${vocabulary.join(', ')}`,
    '',
    'Match on meaning, not wording. "Client organisation", "Company" and',
    '"Registered to" all mean client_name. "Partner assigned" and "Fee earner"',
    'both mean attorney_name. "Internal reference" and "Our ref" mean matter_ref.',
    '',
    'The right cell is the value, copied exactly as the text writes it.',
    'If a fact does not correspond to any name on that list, leave it out.',
    '',
    'RULES',
    '- Include ONLY facts the text literally states. Do not infer, complete,',
    '  normalize or guess. If something is not stated, leave the row out entirely.',
    '- Do not reformat dates or amounts. Copy them as written.',
    '- One fact per row. No nesting, no extra commentary, no heading row.',
    '- Ignore greetings, sign-offs and pleasantries.',
    '',
    'TEXT TO READ',
    '"""',
    String(freeText ?? '').slice(0, 20000),
    '"""',
  ].join('\n');
}

/**
 * Read the record back out of the two-column table the extraction produced.
 *
 * Falls back to a fenced JSON block in the prose reply, so if a future model
 * answers the old way that still works. Two independent sources, same reasoning
 * as the gap list: never depend on one cooperative behaviour.
 *
 * @returns {Object} flat record (raw keys/values, not yet normalized)
 */
export function parseExtractionTable(updatedHtml) {
  if (!updatedHtml) return {};
  const root = parse(String(updatedHtml));
  const record = {};

  for (const row of root.querySelectorAll('tr')) {
    const cells = row.querySelectorAll('td, th');
    if (cells.length < 2) continue;

    const key = decodeEntities(cells[0].structuredText ?? cells[0].text ?? '').trim();
    const value = decodeEntities(cells[1].structuredText ?? cells[1].text ?? '').trim();
    if (!key || !value) continue;
    if (/^(field|key|name)$/i.test(key) && /^(value)$/i.test(value)) continue; // header row

    record[key] = value;
  }

  // Some models answer with a definition list or "key: value" lines instead.
  if (Object.keys(record).length === 0) {
    const text = decodeEntities(root.structuredText ?? root.text ?? '');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([a-z][a-z0-9_ .-]{1,50}?)\s*[:|]\s*(.+?)\s*$/i.exec(line);
      if (m && m[2]) record[m[1]] = m[2];
    }
  }

  return record;
}

/** A short, human-readable summary of what the fill is about to do. */
export function describeFillPlan({ templateHtml, record }) {
  const placeholders = findPlaceholders(templateHtml);
  const conditionals = findConditionals(templateHtml);
  const named = [...new Set(placeholders.filter((p) => p.field).map((p) => p.field))];

  const fillable = named.filter((f) => Object.prototype.hasOwnProperty.call(record, f));
  const unanswered = named.filter((f) => !Object.prototype.hasOwnProperty.call(record, f));
  const unusedRecordKeys = Object.keys(record).filter((k) => !named.includes(k));

  return {
    placeholderCount: placeholders.length,
    blankCount: placeholders.filter((p) => p.field === null).length,
    fields: named,
    fillable,
    unanswered,
    unusedRecordKeys,
    conditionals: conditionals.map((c) => {
      const present = Object.prototype.hasOwnProperty.call(record, c.field);
      return { field: c.field, negated: c.negated, present, branch: (c.negated ? !present : present) ? 'true' : 'false' };
    }),
  };
}
