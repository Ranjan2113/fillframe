/**
 * FillFrame task pane.
 *
 * Talks only to the local FillFrame server. The SuperDocs API key never reaches
 * this file, and this file never calls api.superdocs.app.
 *
 * The one invariant that matters here: nothing is written to the Word document
 * until the user clicks Accept. Every path that could write goes through
 * applyToDocument(), and applyToDocument() is only reachable from that click.
 */

const el = (id) => document.getElementById(id);

const state = {
  record: {},
  format: null,
  fillId: null,
  pollTimer: null,
  proposedHtml: null,
  finalHtml: null,
  gaps: [],
};

/* ------------------------------------------------------------------ *
 * Office bootstrap
 * ------------------------------------------------------------------ */

Office.onReady((info) => {
  if (info.host !== Office.HostType.Word) {
    showBanner('FillFrame is a Word add-in. This pane is running outside Word, so document actions are unavailable.', 'info');
  }
  wireUp();
  refreshHealth();
});

function wireUp() {
  el('parse-btn').addEventListener('click', onParse);
  el('fill-btn').addEventListener('click', onFill);
  el('accept-btn').addEventListener('click', onAccept);
  el('reject-btn').addEventListener('click', onReject);
  el('download-btn').addEventListener('click', onDownload);
  el('health-link').addEventListener('click', (e) => { e.preventDefault(); refreshHealth(); });

  el('record-input').addEventListener('input', () => {
    el('fill-btn').disabled = true;
    hide('record-preview');
    hide('format-badge');
  });
}

/* ------------------------------------------------------------------ *
 * Server calls
 * ------------------------------------------------------------------ */

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  if (data.meter) renderMeter(data.meter);
  return data;
}

async function refreshHealth() {
  try {
    const health = await api('/api/health');
    renderMeter(health.meter);
    el('mode-label').textContent = `mode: ${health.fillMode} / ${health.modelTier}`;

    if (!health.keyConfigured) {
      showBanner('No SuperDocs API key configured. Copy .env.example to .env and paste your key, then restart the server.', 'error');
    } else if (health.apiReachable === false) {
      showBanner(`Cannot reach SuperDocs: ${health.apiError}`, 'error');
    } else {
      hide('banner');
    }
  } catch (err) {
    showBanner(`Cannot reach the FillFrame server: ${err.message}`, 'error');
  }
}

function renderMeter(meter) {
  if (!meter) return;
  const { remaining, limit, spentThisProcess } = meter;
  el('meter').textContent = remaining == null
    ? `${spentThisProcess} ops this session`
    : `${remaining}/${limit ?? '?'} ops left`;
}

/* ------------------------------------------------------------------ *
 * Step 1: read the record
 * ------------------------------------------------------------------ */

async function onParse() {
  const text = el('record-input').value;
  if (!text.trim()) return setStatus('fill-status', 'Paste a record first.', 'error');

  const btn = el('parse-btn');
  btn.disabled = true;
  btn.textContent = 'Reading...';

  try {
    // Send the open document too, so free-text extraction can name its keys
    // after the template's actual fields instead of the source text's labels.
    let templateHtml = null;
    try { templateHtml = await readDocumentHtml(); } catch { /* pane may be outside Word */ }

    const result = await api('/api/parse-record', { method: 'POST', body: { text, templateHtml } });

    state.record = result.record ?? {};
    state.format = result.format;

    const badge = el('format-badge');
    badge.textContent = result.extracted ? `${result.format} (extracted)` : result.format;
    show('format-badge');

    renderRecordTable(state.record);
    renderWarnings(result.warnings ?? []);

    el('fill-btn').disabled = Object.keys(state.record).length === 0;
    if (Object.keys(state.record).length === 0) {
      setStatus('fill-status', 'No fields were found in that paste, so there is nothing to fill from.', 'error');
    } else {
      hide('fill-status');
    }
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Read record';
  }
}

function renderRecordTable(record) {
  const tbody = el('record-table').querySelector('tbody');
  tbody.replaceChildren();

  for (const [key, value] of Object.entries(record)) {
    const tr = document.createElement('tr');
    const tdKey = document.createElement('td');
    const tdVal = document.createElement('td');
    tdKey.textContent = key;
    tdVal.textContent = value;
    tr.append(tdKey, tdVal);
    tbody.append(tr);
  }
  toggle('record-preview', Object.keys(record).length > 0);
}

function renderWarnings(warnings) {
  const box = el('parse-warnings');
  box.replaceChildren();
  if (!warnings.length) return hide('parse-warnings');

  const ul = document.createElement('ul');
  for (const w of warnings) {
    const li = document.createElement('li');
    li.textContent = w;
    ul.append(li);
  }
  box.append(ul);
  show('parse-warnings');
}

/* ------------------------------------------------------------------ *
 * Step 2: fill
 * ------------------------------------------------------------------ */

async function onFill() {
  el('fill-btn').disabled = true;
  setStatus('fill-status', 'Reading the open document...');

  try {
    const templateHtml = await readDocumentHtml();

    setStatus('fill-status', 'Sending to SuperDocs...');
    const started = await api('/api/fill', { method: 'POST', body: { templateHtml, record: state.record } });

    state.fillId = started.fillId;
    renderPlan(started.plan, started.healed);
    setStatus('fill-status', 'Filling. Your document has not been changed.');
    startPolling();
  } catch (err) {
    setStatus('fill-status', err.message, 'error');
    el('fill-btn').disabled = false;
  }
}

/** Read the open document as HTML. Documented as close-but-not-exact by Microsoft. */
function readDocumentHtml() {
  return Word.run(async (context) => {
    const html = context.document.body.getHtml();
    await context.sync();
    return html.value;
  });
}

function renderPlan(plan, healed = []) {
  if (!plan) return hide('plan-summary');

  const bits = [
    `<strong>${plan.placeholderCount}</strong> placeholder(s) found`,
    `<strong>${plan.fillable.length}</strong> the record can fill`,
    `<strong>${plan.unanswered.length}</strong> it cannot`,
  ];
  if (plan.conditionals.length) {
    bits.push(`conditionals: ${plan.conditionals.map((c) => `${c.field}=${c.branch}`).join(', ')}`);
  }
  if (plan.unusedRecordKeys.length) {
    bits.push(`unused record field(s): ${plan.unusedRecordKeys.join(', ')}`);
  }
  if (healed.length) {
    bits.push(`repaired <strong>${healed.length}</strong> placeholder(s) that Word had split across formatting runs`);
  }

  el('plan-summary').innerHTML = bits.join(' &middot; ');
  show('plan-summary');
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(pollOnce, 2000);
  pollOnce();
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

async function pollOnce() {
  if (!state.fillId) return;
  try {
    const status = await api(`/api/fill/${state.fillId}`);

    if (status.state === 'failed') {
      stopPolling();
      setStatus('fill-status', status.error ?? 'The fill failed.', 'error');
      el('fill-btn').disabled = false;
      return;
    }

    if (status.state === 'awaiting_review') {
      stopPolling();
      onProposalReady(status);
      return;
    }

    if (status.state === 'done') {
      stopPolling();
      return;
    }

    setStatus('fill-status', `Working (${status.state})... your document has not been changed.`);
  } catch (err) {
    stopPolling();
    setStatus('fill-status', err.message, 'error');
    el('fill-btn').disabled = false;
  }
}

/* ------------------------------------------------------------------ *
 * Step 3: review
 * ------------------------------------------------------------------ */

function onProposalReady(status) {
  state.proposedHtml = status.proposedHtml;
  const analysis = status.preview;
  state.gaps = analysis?.gaps ?? [];

  setStatus('fill-status', 'Proposal ready for review.', 'ok');
  renderChanges(status.pendingChanges ?? []);
  renderPreview(status.proposedHtml);
  renderGaps(state.gaps);

  // Accepting a document that still has holes should feel like a decision.
  el('accept-btn').classList.toggle('has-gaps', state.gaps.length > 0);
  el('accept-btn').textContent = state.gaps.length
    ? `Accept with ${state.gaps.length} gap(s)`
    : 'Accept and insert';

  show('review-section');
}

function renderChanges(changes) {
  const list = el('changes-list');
  list.replaceChildren();

  if (!changes.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'SuperDocs returned the filled document as a whole rather than as separate reviewable changes. Use the preview below.';
    list.append(p);
    return;
  }

  for (const change of changes) {
    const card = document.createElement('div');
    card.className = 'change';

    const head = document.createElement('div');
    head.className = 'change-head';
    const op = document.createElement('span');
    op.className = 'change-op';
    op.textContent = change.operation ?? 'edit';
    const why = document.createElement('span');
    why.className = 'change-why';
    why.textContent = change.ai_explanation ?? '';
    head.append(op, why);
    card.append(head);

    const diff = document.createElement('div');
    diff.className = 'change-diff';
    if (change.old_html) diff.append(diffSide('diff-old', change.old_html));
    if (change.new_html) diff.append(diffSide('diff-new', change.new_html));
    card.append(diff);

    list.append(card);
  }
}

function diffSide(className, html) {
  const div = document.createElement('div');
  div.className = `diff-side ${className}`;
  // textContent, not innerHTML: this is a diff OF markup, so it must be shown
  // as markup, not rendered as it.
  div.textContent = stripTags(html);
  return div;
}

const stripTags = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function renderPreview(html) {
  const body = el('preview-body');
  body.replaceChildren();
  if (!html) {
    body.textContent = 'No preview available.';
    return;
  }
  // The proposal is rendered so the user can see the formatting. It comes from
  // our own server, which got it from SuperDocs.
  body.innerHTML = html;
}

async function onAccept() {
  el('accept-btn').disabled = true;
  el('reject-btn').disabled = true;
  setStatus('fill-status', 'Applying...');

  try {
    const result = await api(`/api/fill/${state.fillId}/decision`, { method: 'POST', body: { approved: true } });

    if (result.state !== 'done') {
      throw new Error(result.error ?? `Unexpected state after accepting: ${result.state}`);
    }

    state.finalHtml = result.finalHtml;
    state.gaps = result.result?.gaps ?? state.gaps;
    renderGaps(state.gaps);
    renderChecks(result.result);

    await applyToDocument(state.finalHtml);

    hide('review-section');
    show('export-section');
    setStatus('fill-status', 'Applied to the document.', 'ok');
  } catch (err) {
    setStatus('fill-status', err.message, 'error');
  } finally {
    el('accept-btn').disabled = false;
    el('reject-btn').disabled = false;
  }
}

async function onReject() {
  el('accept-btn').disabled = true;
  el('reject-btn').disabled = true;
  try {
    await api(`/api/fill/${state.fillId}/decision`, { method: 'POST', body: { approved: false } });
    hide('review-section');
    setStatus('fill-status', 'Rejected. Your document was not changed, and nothing was billed.', 'ok');
    el('fill-btn').disabled = false;
  } catch (err) {
    setStatus('fill-status', err.message, 'error');
  } finally {
    el('accept-btn').disabled = false;
    el('reject-btn').disabled = false;
  }
}

/**
 * Write the result into Word.
 *
 * Preferred path is a real .docx parsed by Word itself, which survives the
 * round trip better than HTML does. insertHtml is the fallback.
 */
async function applyToDocument(html) {
  try {
    const exported = await api('/api/export', { method: 'POST', body: { html, filename: 'FillFrame-output.docx' } });
    state.lastExport = exported;

    await Word.run(async (context) => {
      context.document.body.insertFileFromBase64(exported.base64, Word.InsertLocation.replace);
      await context.sync();
    });

    if (exported.warnings?.length) {
      showBanner(`Export completed with ${exported.warnings.length} non-fatal warning(s). See the server log.`, 'info');
    }
  } catch (err) {
    console.warn('docx insert failed, falling back to HTML insert:', err);
    await Word.run(async (context) => {
      context.document.body.insertHtml(html, Word.InsertLocation.replace);
      await context.sync();
    });
    showBanner('Inserted as HTML because the .docx path failed. Formatting fidelity may be lower.', 'info');
  }
}

/* ------------------------------------------------------------------ *
 * Gaps -- always rendered
 * ------------------------------------------------------------------ */

function renderGaps(gaps) {
  const panel = el('gaps-panel');
  panel.replaceChildren();

  if (!gaps || gaps.length === 0) {
    panel.className = 'gaps gaps-empty';
    const p = document.createElement('p');
    p.className = 'gaps-clear';
    p.textContent = 'No gaps -- every placeholder was filled from the record.';
    panel.append(p);
    return;
  }

  panel.className = 'gaps';

  const count = document.createElement('p');
  count.className = 'gaps-count';
  count.textContent = `${gaps.length} unfilled field${gaps.length === 1 ? '' : 's'}`;
  panel.append(count);

  const ul = document.createElement('ul');
  ul.className = 'gap-list';

  for (const gap of gaps) {
    const li = document.createElement('li');
    li.className = `gap-item kind-${gap.kind ?? 'unknown'}`;

    const field = document.createElement('span');
    field.className = 'gap-field';
    field.textContent = gap.field;

    const reason = document.createElement('span');
    reason.className = 'gap-reason';
    reason.textContent = gap.reason ?? '';

    li.append(field, reason);

    if (gap.context) {
      const ctx = document.createElement('span');
      ctx.className = 'gap-context';
      ctx.textContent = gap.context;
      li.append(ctx);
    }
    ul.append(li);
  }

  panel.append(ul);
}

function renderChecks(result) {
  if (!result) return;
  const problems = [];

  if (!result.checks?.invention?.ok) {
    const tokens = result.checks.invention.suspicious.map((s) => s.token).join(', ');
    problems.push(`Possible invented content: ${tokens}. Check these against your record before sending this document.`);
  }
  if (!result.checks?.vanishedFields?.ok) {
    problems.push(`Field(s) disappeared without being reported: ${result.checks.vanishedFields.vanished.join(', ')}.`);
  }
  if (result.checks?.unresolvedConditionals?.length) {
    problems.push(`Unresolved conditional marker(s) left in the document: ${result.checks.unresolvedConditionals.map((c) => c.raw).join(', ')}.`);
  }

  if (problems.length) showBanner(problems.join(' '), 'error');
}

/* ------------------------------------------------------------------ *
 * Step 4: export
 * ------------------------------------------------------------------ */

async function onDownload() {
  const html = state.finalHtml ?? state.proposedHtml;
  if (!html) return setStatus('export-status', 'Nothing to export yet.', 'error');

  setStatus('export-status', 'Building .docx...');
  try {
    const exported = state.lastExport ?? await api('/api/export', { method: 'POST', body: { html, filename: 'FillFrame-output.docx' } });
    downloadBase64(exported.base64, exported.filename ?? 'FillFrame-output.docx', exported.contentType);
    setStatus('export-status', `Downloaded ${exported.filename} (${Math.round(exported.bytes / 1024)} KB).`, 'ok');
  } catch (err) {
    setStatus('export-status', err.message, 'error');
  }
}

function downloadBase64(base64, filename, contentType) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: contentType || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/* ------------------------------------------------------------------ *
 * Small DOM helpers
 * ------------------------------------------------------------------ */

function show(id) { el(id).hidden = false; }
function hide(id) { el(id).hidden = true; }
function toggle(id, on) { el(id).hidden = !on; }

function setStatus(id, text, kind = '') {
  const node = el(id);
  node.textContent = text;
  node.className = `status ${kind}`.trim();
  node.hidden = false;
}

function showBanner(text, kind = 'info') {
  const banner = el('banner');
  banner.textContent = text;
  banner.className = `banner ${kind}`;
  banner.hidden = false;
}
