/**
 * Fill orchestration and the in-memory job store.
 *
 * Two paths, one shared gap/verification pipeline:
 *
 *   async (default) -- SuperDocs' native review-before-apply. The proposed
 *                      changes come back as a batch the user accepts or rejects
 *                      before anything is applied. Denied changes are not billed.
 *   sync            -- one POST /v1/chat. Review is local: the pane still shows
 *                      the proposal first, but SuperDocs has already produced
 *                      the final HTML. The escape hatch if the async shapes
 *                      misbehave against the live API.
 *
 * Job state lives in a Map, so it is lost on restart. That is a deliberate
 * one-day-deadline choice and it is stated in the README rather than hidden.
 */

import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import * as sd from './superdocs.js';
import { healFragmentedPlaceholders, findPlaceholders, findConditionals } from './placeholders.js';
import { buildFillPrompt, describeFillPlan } from './prompt.js';
import { buildGapList, verifyGapCoverage } from './gaps.js';
import { detectInventedContent, detectVanishedFields } from './invention.js';

const jobs = new Map();

/** Jobs older than this are dropped so a long-running server does not grow forever. */
const JOB_TTL_MS = 2 * 60 * 60 * 1000;

function sweep() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) if (job.createdAt < cutoff) jobs.delete(id);
}

export function getJobRecord(fillId) {
  return jobs.get(fillId) ?? null;
}

/**
 * Start a fill.
 * @returns {{fillId: string, mode: string, plan: object, healed: Array}}
 */
export async function startFill({ templateHtml, record }) {
  sweep();

  if (!templateHtml || !String(templateHtml).trim()) {
    throw Object.assign(new Error('The document appears to be empty -- nothing to fill.'), { status: 400 });
  }

  // Repair placeholders Word split across runs BEFORE anything else sees the
  // document. Skipping this silently loses fields from both the fill and the
  // gap list, which is the worst combination.
  const { html: healedHtml, healed } = healFragmentedPlaceholders(templateHtml);

  const plan = describeFillPlan({ templateHtml: healedHtml, record });
  const fillId = randomUUID();
  const sessionId = `fillframe-${fillId}`;
  const message = buildFillPrompt({ templateHtml: healedHtml, record });

  const job = {
    fillId,
    sessionId,
    mode: config.fillMode,
    createdAt: Date.now(),
    templateHtml: healedHtml,
    originalHtml: templateHtml,
    record,
    plan,
    healed,
    superdocsJobId: null,
    state: 'starting',
    decision: null,
    finalHtml: null,
    responseText: null,
    result: null,
    error: null,
  };
  jobs.set(fillId, job);

  try {
    if (config.fillMode === 'sync') {
      const response = await sd.chat({ message, sessionId, documentHtml: healedHtml });
      job.responseText = response?.response ?? '';
      job.proposedHtml = response?.document_changes?.updated_html ?? null;
      job.state = job.proposedHtml ? 'awaiting_review' : 'failed';
      if (!job.proposedHtml) job.error = 'SuperDocs returned no updated HTML.';
    } else {
      const started = await sd.chatAsync({ message, sessionId, documentHtml: healedHtml, approvalMode: 'ask_every_time' });
      job.superdocsJobId = started?.job_id ?? null;
      job.state = 'running';
      if (!job.superdocsJobId) {
        job.state = 'failed';
        job.error = 'SuperDocs did not return a job_id.';
      }
    }
  } catch (err) {
    job.state = 'failed';
    job.error = err.message;
    throw err;
  }

  return { fillId, mode: job.mode, plan, healed };
}

/**
 * Current status, polled by the pane. Each call costs zero operations.
 */
export async function getFillStatus(fillId) {
  const job = jobs.get(fillId);
  if (!job) throw Object.assign(new Error('Unknown fill id (the server may have restarted).'), { status: 404 });

  if (job.state === 'sync-review' || job.state === 'awaiting_review' || job.state === 'done' || job.state === 'failed') {
    return snapshot(job);
  }

  if (job.mode === 'sync') return snapshot(job);

  const remote = sd.normalizeJob(await sd.getJob(job.superdocsJobId));
  job.lastRemote = remote;

  if (remote.status === 'failed') {
    job.state = 'failed';
    job.error = remote.error ?? 'The SuperDocs job failed.';
    return snapshot(job);
  }

  // The large-edit continue prompt shares the awaiting_approval status but is a
  // completely different thing. Calling /approve on it returns 409, so resume it
  // here and keep polling rather than surfacing it as a review.
  if (remote.needsContinue) {
    await sd.continueJob({ sessionId: job.sessionId, jobId: job.superdocsJobId, keepGoing: true });
    job.state = 'running';
    return snapshot(job);
  }

  if (remote.needsReview) {
    job.state = 'awaiting_review';
    job.pendingChanges = remote.pendingChanges;
    job.pendingDecisions = remote.pendingDecisions;
    return snapshot(job);
  }

  if (remote.status === 'completed') {
    // Completed without ever pausing for review: either approval_mode was
    // ignored or the edit needed no changes. Treat the result as a proposal and
    // review it locally, so we never apply anything unreviewed.
    job.proposedHtml = remote.updatedHtml;
    job.responseText = remote.responseText ?? '';
    job.state = job.proposedHtml ? 'awaiting_review' : 'failed';
    if (!job.proposedHtml) job.error = 'The job completed but returned no document HTML.';
    return snapshot(job);
  }

  job.state = 'running';
  return snapshot(job);
}

/**
 * Accept or reject the proposal.
 *
 * Rejection is free: SuperDocs does not bill denied review-mode changes.
 */
export async function decideFill(fillId, { approved, feedback, changeDecisions }) {
  const job = jobs.get(fillId);
  if (!job) throw Object.assign(new Error('Unknown fill id (the server may have restarted).'), { status: 404 });
  if (job.state !== 'awaiting_review') {
    throw Object.assign(new Error(`This fill is not awaiting review (state: ${job.state}).`), { status: 409 });
  }

  job.decision = approved ? 'accepted' : 'rejected';

  if (!approved) {
    // Native review: tell SuperDocs so the changes are dropped and unbilled.
    if (job.mode === 'async' && job.superdocsJobId && job.pendingChanges?.length) {
      await sd.approveChanges({
        sessionId: job.sessionId,
        jobId: job.superdocsJobId,
        approved: false,
        feedback: feedback ?? 'Rejected in the FillFrame review step.',
        changes: job.pendingChanges.map((c) => ({ change_id: c.change_id, approved: false })),
      });
    }
    job.state = 'rejected';
    return snapshot(job);
  }

  if (job.mode === 'async' && job.superdocsJobId && job.pendingChanges?.length) {
    await sd.approveChanges({
      sessionId: job.sessionId,
      jobId: job.superdocsJobId,
      approved: true,
      changes: (changeDecisions?.length ? changeDecisions : job.pendingChanges.map((c) => ({ change_id: c.change_id, approved: true }))),
    });

    const finished = await sd.pollJob(job.superdocsJobId, { until: (j) => j.isTerminal });
    if (finished.status !== 'completed') {
      job.state = 'failed';
      job.error = finished.error ?? `Job ended as ${finished.status}.`;
      return snapshot(job);
    }
    job.proposedHtml = finished.updatedHtml ?? job.proposedHtml;
    job.responseText = finished.responseText ?? job.responseText ?? '';
  }

  job.finalHtml = job.proposedHtml;
  job.result = analyzeResult(job);
  job.state = 'done';
  return snapshot(job);
}

/**
 * Everything that can be checked about a filled document, checked.
 * Exported so the offline tests can run it over recorded fixtures.
 */
export function analyzeResult({ templateHtml, finalHtml, record, responseText }) {
  const html = finalHtml ?? '';
  const { gaps, stats } = buildGapList({ filledHtml: html, record, responseText: responseText ?? '' });
  const coverage = verifyGapCoverage(html, gaps);
  const invention = detectInventedContent({ templateHtml, filledHtml: html, record, gaps });

  const unresolvedConditionals = findConditionals(html);

  // A field that controls a conditional is exempt from the "vanished" check.
  // When the record does not answer it, the section resolves to its false
  // branch and the field is SUPPOSED to disappear -- that is rule (b) working,
  // not a value going missing unreported. Without this exemption every
  // correctly-resolved false branch would raise a spurious alarm.
  const conditionalFields = new Set(findConditionals(templateHtml).map((c) => c.field));
  const templateFields = [...new Set(
    findPlaceholders(templateHtml)
      .filter((p) => p.field && !conditionalFields.has(p.field))
      .map((p) => p.field),
  )];
  const vanished = detectVanishedFields({ templateFields, record, gaps, filledHtml: html });

  return {
    gaps,
    stats,
    checks: {
      gapCoverage: coverage,
      invention,
      vanishedFields: vanished,
      unresolvedConditionals,
    },
    ok: coverage.ok && invention.ok && vanished.ok && unresolvedConditionals.length === 0,
  };
}

function snapshot(job) {
  return {
    fillId: job.fillId,
    state: job.state,
    mode: job.mode,
    error: job.error,
    plan: job.plan,
    healed: job.healed ?? [],
    decision: job.decision,

    // Native review payload: old_html/new_html per change gives a real diff.
    pendingChanges: (job.pendingChanges ?? []).map((c) => ({
      change_id: c.change_id,
      operation: c.operation,
      chunk_id: c.chunk_id,
      old_html: c.old_html,
      new_html: c.new_html,
      ai_explanation: c.ai_explanation,
    })),

    proposedHtml: job.state === 'awaiting_review' ? job.proposedHtml ?? null : null,
    finalHtml: job.state === 'done' ? job.finalHtml : null,

    // Gaps are computed on the proposal too, so the panel is populated BEFORE
    // the user decides -- seeing the gaps is part of deciding.
    preview: job.state === 'awaiting_review' && job.proposedHtml
      ? analyzeResult({ templateHtml: job.templateHtml, finalHtml: job.proposedHtml, record: job.record, responseText: job.responseText })
      : null,

    result: job.result,
    meter: sd.getMeter(),
  };
}
