/**
 * The only module that talks to api.superdocs.app.
 *
 * Written against docs/SUPERDOCS-API.md, which was transcribed from the raw
 * llms-full.txt rather than from a summary of it. Several shapes here are
 * counter-intuitive and are called out at their call sites -- notably that a
 * completed job nests everything under `result`, and that /approve rejects any
 * request missing a top-level `approved` with a 422.
 */

import { config, assertApiKey } from './config.js';

/* ------------------------------------------------------------------ *
 * Cost guardrails
 *
 * The free tier is 500 operations a month. Two brakes, because the account's
 * own number lags a little behind a burst of calls:
 *   - remaining: the last monthly_remaining SuperDocs reported.
 *   - spent:     billable calls this process has issued.
 * ------------------------------------------------------------------ */

const meter = {
  remaining: null,
  limit: null,
  used: null,
  tier: null,
  spentThisProcess: 0,
};

export function getMeter() {
  return { ...meter, floor: config.opsFloor, budget: config.opsBudget };
}

function assertBudget() {
  if (meter.remaining !== null && meter.remaining <= config.opsFloor) {
    throw Object.assign(
      new Error(
        `Quota floor reached: SuperDocs reports ${meter.remaining} operations left this month, ` +
        `and OPS_FLOOR is ${config.opsFloor}. Refusing to spend more. Raise OPS_FLOOR in .env to override.`,
      ),
      { status: 429, code: 'OPS_FLOOR' },
    );
  }
  if (meter.spentThisProcess >= config.opsBudget) {
    throw Object.assign(
      new Error(
        `This server process has already issued ${meter.spentThisProcess} billable calls ` +
        `(OPS_BUDGET=${config.opsBudget}). Refusing more -- restart the server if this is expected.`,
      ),
      { status: 429, code: 'OPS_BUDGET' },
    );
  }
}

/** Record the `usage` block that rides along on every chat response. */
function recordUsage(usage) {
  if (!usage || typeof usage !== 'object') return;
  if (Number.isFinite(usage.monthly_remaining)) meter.remaining = usage.monthly_remaining;
  if (Number.isFinite(usage.monthly_limit)) meter.limit = usage.monthly_limit;
  if (Number.isFinite(usage.monthly_used)) meter.used = usage.monthly_used;
  if (usage.subscription_tier) meter.tier = usage.subscription_tier;
}

/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */

async function request(path, { method = 'GET', body, billable = false, raw = false } = {}) {
  assertApiKey();
  if (billable) {
    assertBudget();
    meter.spentThisProcess += 1;
  }

  const response = await fetch(`${config.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (raw) {
    if (!response.ok) throw await toError(response, path);
    return response;
  }

  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }

  if (!response.ok) {
    throw Object.assign(new Error(describeError(response.status, payload, path)), {
      status: response.status,
      payload,
      path,
    });
  }

  recordUsage(payload?.usage ?? payload?.result?.usage);
  return payload;
}

async function toError(response, path) {
  const text = await response.text().catch(() => '');
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text }; }
  return Object.assign(new Error(describeError(response.status, payload, path)), {
    status: response.status, payload, path,
  });
}

function describeError(status, payload, path) {
  const detail = payload?.detail ?? payload?.message ?? payload?.error ?? payload?.raw ?? '';
  const base = `SuperDocs ${status} on ${path}${detail ? `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`;

  if (status === 401) {
    return `${base}\nCheck SUPERDOCS_API_KEY in .env. Note that /v1/users/* routes reject sk_ keys by design -- FillFrame does not call them.`;
  }
  if (status === 422 && path.endsWith('/approve')) {
    return `${base}\nThe approve endpoint requires a top-level "approved" field on every shape, including batches.`;
  }
  if (status === 409) {
    return `${base}\nA 409 here usually means the job was paused by a continue_prompt, not a change review. Branch on metadata.awaiting_kind before choosing /approve vs /continue.`;
  }
  return base;
}

/* ------------------------------------------------------------------ *
 * Endpoints
 * ------------------------------------------------------------------ */

/** Cheapest possible key check -- documented as costing zero operations. */
export async function listSessions() {
  return request('/v1/sessions');
}

/** POST /v1/chat -- synchronous edit. Billable. */
export async function chat({ message, sessionId, documentHtml, modelTier, thinkingDepth }) {
  const body = {
    message,
    session_id: sessionId,
    ...(documentHtml ? { document_html: documentHtml } : {}),
    model_tier: modelTier ?? config.modelTier,
    thinking_depth: thinkingDepth ?? config.thinkingDepth,
  };
  return request('/v1/chat', { method: 'POST', body, billable: true });
}

/** POST /v1/chat/async -- returns { job_id, status }. Billable. */
export async function chatAsync({ message, sessionId, documentHtml, approvalMode = 'ask_every_time', modelTier, thinkingDepth }) {
  const body = {
    message,
    session_id: sessionId,
    ...(documentHtml ? { document_html: documentHtml } : {}),
    approval_mode: approvalMode,
    model_tier: modelTier ?? config.modelTier,
    thinking_depth: thinkingDepth ?? config.thinkingDepth,
  };
  return request('/v1/chat/async', { method: 'POST', body, billable: true });
}

/** GET /v1/jobs/{id} -- free to poll. */
export async function getJob(jobId) {
  return request(`/v1/jobs/${encodeURIComponent(jobId)}`);
}

/**
 * POST /v1/chat/{session_id}/approve
 *
 * `job_id` is required, and so is a TOP-LEVEL `approved` -- omitting it returns
 * a generic 422 even when every entry in `changes` carries its own decision.
 * Denied changes are not billed.
 */
export async function approveChanges({ sessionId, jobId, approved, changes, feedback }) {
  const body = { job_id: jobId, approved: Boolean(approved) };
  if (Array.isArray(changes) && changes.length) {
    body.changes = changes.map((c) => ({
      change_id: c.change_id,
      ...(c.approved === undefined ? {} : { approved: Boolean(c.approved) }),
      ...(c.feedback ? { feedback: c.feedback } : {}),
    }));
  }
  if (feedback) body.feedback = feedback;

  return request(`/v1/chat/${encodeURIComponent(sessionId)}/approve`, { method: 'POST', body });
}

/** POST /v1/chat/{session_id}/continue -- for the OTHER flavour of awaiting_approval. */
export async function continueJob({ sessionId, jobId, keepGoing = true }) {
  return request(`/v1/chat/${encodeURIComponent(sessionId)}/continue`, {
    method: 'POST',
    body: { job_id: jobId, continue: Boolean(keepGoing) },
  });
}

/**
 * POST /v1/documents/export -- binary response.
 * Non-fatal problems arrive in X-Export-Warnings as base64 JSON; we surface
 * them rather than swallowing them.
 * @returns {{buffer: Buffer, contentType: string, filename: string|null, warnings: Array}}
 */
export async function exportDocument({ html, sessionId, format = 'docx', options = {} }) {
  const body = { format, options };
  if (html) body.html = html;
  else if (sessionId) body.session_id = sessionId;
  else throw new Error('exportDocument needs either html or sessionId.');

  const response = await request('/v1/documents/export', { method: 'POST', body, raw: true });
  const buffer = Buffer.from(await response.arrayBuffer());

  return {
    buffer,
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    filename: parseFilename(response.headers.get('content-disposition')),
    warnings: parseExportWarnings(response.headers.get('x-export-warnings')),
  };
}

function parseFilename(disposition) {
  if (!disposition) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star) return decodeURIComponent(star[1]);
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  return plain ? plain[1] : null;
}

function parseExportWarnings(header) {
  if (!header) return [];
  try {
    const decoded = Buffer.from(header, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [{ message: 'Export returned warnings that could not be decoded.', raw: header }];
  }
}

/* ------------------------------------------------------------------ *
 * Job helpers
 * ------------------------------------------------------------------ */

export const JOB_TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/**
 * Normalize a job payload into one predictable shape.
 *
 * Three traps live here:
 *   - a COMPLETED job nests response/document_changes/usage under `result`;
 *   - the in-flight status is `in_progress`, not `processing`;
 *   - `awaiting_approval` means two different things -- a change review, or a
 *     large-edit continue prompt. Calling the wrong endpoint returns 409, so
 *     `awaitingKind` is surfaced explicitly and callers must branch on it.
 */
export function normalizeJob(job) {
  const status = job?.status ?? 'unknown';
  const result = job?.result ?? null;
  const metadata = job?.metadata ?? {};
  const awaitingKind = metadata.awaiting_kind ?? null;

  if (result?.usage) recordUsage(result.usage);

  return {
    jobId: job?.job_id ?? null,
    status,
    isTerminal: JOB_TERMINAL.has(status),
    error: job?.error ?? null,

    awaitingApproval: status === 'awaiting_approval',
    awaitingKind,
    needsContinue: status === 'awaiting_approval' && awaitingKind === 'continue_prompt',
    needsReview: status === 'awaiting_approval' && awaitingKind !== 'continue_prompt',

    pendingChanges: Array.isArray(metadata.pending_changes) ? metadata.pending_changes : [],
    pendingDecisions: metadata.pending_batch_decisions ?? {},
    continuePrompt: metadata.continue_prompt ?? null,

    responseText: result?.response ?? null,
    updatedHtml: result?.document_changes?.updated_html ?? null,
    usage: result?.usage ?? null,
    raw: job,
  };
}

/** Poll until the job leaves the given states. */
export async function pollJob(jobId, { until = (j) => j.isTerminal || j.awaitingApproval, timeoutMs = config.pollTimeoutMs, intervalMs = config.pollIntervalMs } = {}) {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const job = normalizeJob(await getJob(jobId));
    if (until(job)) return job;

    if (Date.now() > deadline) {
      throw Object.assign(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting on job ${jobId} (last status: ${job.status}).`), {
        status: 504,
        job,
      });
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
