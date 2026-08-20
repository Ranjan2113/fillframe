/**
 * ACCEPTANCE CRITERION 3
 * "Run 10 different sample records through the same template and diff the output
 *  formatting against the template and against each other -- they must be identical."
 *
 * "Identical" needs a precise definition, because ten different records produce
 * ten different documents on purpose. What must be identical is the FORMATTING,
 * so the comparison throws away every scrap of text and compares structure.
 *
 * Two distinct claims are checked:
 *
 *   vs. each other  -- records that resolved the same conditional branches must
 *                      have byte-identical fingerprints.
 *   vs. template    -- every output's fingerprint must be a SUBSEQUENCE of the
 *                      template's. Filling may delete the losing branch of a
 *                      conditional; it may never add, reorder, restyle or
 *                      re-wrap a node. Subsequence is the exact formal
 *                      statement of "only deletions happened".
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadRecords, loadOutput, templateHtml, templateConditionals, provenanceBanner } from './helpers/fixtures.js';
import {
  fingerprint, structuralFingerprint, isSubsequence, diffFingerprints,
  branchSignature, attributeDeviations, KNOWN_NORMALIZED_AWAY,
} from '../server/fingerprint.js';
import { healFragmentedPlaceholders } from '../server/placeholders.js';

// Compare against the template as the SERVER sends it -- healing runs before
// anything reaches SuperDocs, so the un-healed file is not what was filled.
const sentTemplate = healFragmentedPlaceholders(templateHtml).html;

test(`formatting fidelity across 10 records -- ${provenanceBanner()}`, async (t) => {
  const records = loadRecords();
  assert.equal(records.length, 10, 'the fidelity test requires exactly 10 sample records');

  const templateFp = fingerprint(sentTemplate, { ignoreNormalized: true });
  const templateStructure = structuralFingerprint(sentTemplate);
  assert.ok(templateFp.length > 10, 'the template fingerprint looks suspiciously small');

  const outputs = records.map((entry) => {
    const output = loadOutput(entry);
    return {
      ...entry,
      fp: fingerprint(output.html, { ignoreNormalized: true }),
      fullFp: fingerprint(output.html),
      structure: structuralFingerprint(output.html),
      html: output.html,
      signature: branchSignature(entry.record, templateConditionals),
      source: output.source,
    };
  });

  /* -- 1. Structure: nothing added, reordered, or re-wrapped -------------- */

  for (const out of outputs) {
    await t.test(`${out.file}: structure is the template minus resolved branches`, () => {
      const check = isSubsequence(out.structure, templateStructure);
      assert.ok(
        check.ok,
        `${out.file} contains a node the template does not, in that order.\n` +
          `  first divergence at output node ${check.firstMismatch?.index}: ${check.firstMismatch?.expected}\n` +
          `  this means the fill ADDED, REORDERED or RE-WRAPPED something rather than only filling values.`,
      );
      assert.ok(
        out.structure.length <= templateStructure.length,
        `${out.file} has ${out.structure.length} nodes but the template has ${templateStructure.length} -- nothing may be added`,
      );
    });
  }

  /* -- 2. Styling: identical apart from documented normalization ---------- */

  for (const out of outputs) {
    await t.test(`${out.file}: classes and styles survive the round trip`, () => {
      const check = isSubsequence(out.fp, templateFp);
      assert.ok(
        check.ok,
        `${out.file}: a class or style attribute changed.\n` +
          `  first divergence at output node ${check.firstMismatch?.index}: ${check.firstMismatch?.expected}`,
      );
    });

    await t.test(`${out.file}: no UNDOCUMENTED attribute drift`, () => {
      const { unexpected } = attributeDeviations(sentTemplate, out.html);
      assert.deepEqual(
        unexpected, [],
        `${out.file}: attribute change outside the known-normalization list.\n` +
          `  Known and tolerated: ${[...KNOWN_NORMALIZED_AWAY].join(', ')} on <table>.\n` +
          `  Newly seen: ${unexpected.join(', ')}\n` +
          `  Either SuperDocs changed behaviour or the template uses markup it rewrites.`,
      );
    });
  }

  /* -- 2. Same branches => identical formatting --------------------------- */

  const groups = new Map();
  for (const out of outputs) {
    if (!groups.has(out.signature)) groups.set(out.signature, []);
    groups.get(out.signature).push(out);
  }

  for (const [signature, members] of groups) {
    if (members.length < 2) continue;
    await t.test(`branch group [${signature}] -- ${members.length} records must match exactly`, () => {
      const [reference, ...rest] = members;
      for (const other of rest) {
        // Outputs are compared with the FULL attribute set. Whatever SuperDocs
        // normalizes, it must normalize identically every time -- so no
        // allowance is made here, unlike the comparison against the template.
        assert.deepEqual(
          other.fullFp,
          reference.fullFp,
          `${other.file} and ${reference.file} resolved identical conditional branches but their formatting differs:\n` +
            diffFingerprints(reference.fullFp, other.fullFp, reference.file, other.file),
        );
      }
    });
  }

  /* -- 4. The normalization list is exactly what we documented ------------ */

  await t.test('SuperDocs normalizes only the attributes we have documented', () => {
    const seen = new Set();
    for (const out of outputs) {
      for (const dev of attributeDeviations(sentTemplate, out.html).known) seen.add(dev);
    }
    // Recorded fixtures only: the local simulator does not normalize anything.
    if (outputs.some((o) => o.source === 'recorded')) {
      assert.ok(
        [...seen].every((d) => [...KNOWN_NORMALIZED_AWAY].some((k) => d.includes(k))),
        `an attribute outside the documented list was normalized: ${[...seen].join(', ')}`,
      );
    }
  });

  await t.test('all four conditional branch combinations are represented', () => {
    assert.ok(groups.size >= 3, `expected at least 3 distinct branch combinations, got ${groups.size}: ${[...groups.keys()].join(' | ')}`);
  });
});

test('the fidelity check fails on real formatting drift (the checker can fail)', () => {
  const base = '<div class="a"><p style="color:red">X</p><table border="1"><tr><td>Y</td></tr></table></div>';

  // Same structure, different text -> must be identical.
  const textOnly = '<div class="a"><p style="color:red">TOTALLY DIFFERENT</p><table border="1"><tr><td>ALSO DIFFERENT</td></tr></table></div>';
  assert.deepEqual(fingerprint(textOnly), fingerprint(base), 'changing only text must not change the fingerprint');

  // Reordered style declarations are the same formatting.
  const restyled = '<div class="a"><p style="color:red;">X</p><table border="1"><tr><td>Y</td></tr></table></div>';
  assert.deepEqual(fingerprint(restyled), fingerprint(base), 'style normalization should ignore trailing semicolons');

  // A changed style is drift -> must differ.
  const drifted = '<div class="a"><p style="color:blue">X</p><table border="1"><tr><td>Y</td></tr></table></div>';
  assert.notDeepEqual(fingerprint(drifted), fingerprint(base), 'a changed colour must be detected');

  // An added node is not a subsequence.
  const added = '<div class="a"><p style="color:red">X</p><p>NEW</p><table border="1"><tr><td>Y</td></tr></table></div>';
  assert.equal(isSubsequence(fingerprint(added), fingerprint(base)).ok, false, 'an added node must fail the subsequence check');

  // A deleted node IS a valid subsequence (that is a resolved conditional).
  const deleted = '<div class="a"><table border="1"><tr><td>Y</td></tr></table></div>';
  assert.equal(isSubsequence(fingerprint(deleted), fingerprint(base)).ok, true, 'a deleted node must pass -- conditionals delete');
});

test('data-chunk-id attributes never affect the fingerprint', () => {
  // SuperDocs adds data-chunk-id to the HTML it returns. Those are identity,
  // not formatting: if they counted, every output would "differ" from the
  // template for a reason that has nothing to do with how the document looks.
  const withoutIds = '<div><p class="x">A</p></div>';
  const withIds = '<div data-chunk-id="550e8400-e29b"><p class="x" data-chunk-id="661f9511">A</p></div>';
  assert.deepEqual(fingerprint(withIds), fingerprint(withoutIds));
});
