/**
 * FillFrame server.
 *
 * Serves the task pane AND the API from one HTTPS origin, which removes CORS
 * from the picture entirely. The SuperDocs API key lives in this process and
 * is never sent to the pane.
 */

import express from 'express';
import https from 'node:https';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { config, isKeyConfigured, describeKeyProblem } from './config.js';
import * as sd from './superdocs.js';
import { parseRecord, mergeRecords, recordFromExtractionResponse } from './record.js';
import { buildExtractionPrompt, parseExtractionTable } from './prompt.js';
import { extractModelPayload } from './gaps.js';
import { startFill, getFillStatus, decideFill } from './fill.js';
import { findPlaceholders } from './placeholders.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const app = express();
app.use(express.json({ limit: '25mb' }));

app.use('/pane', express.static(path.join(ROOT, 'pane')));
app.get('/', (_req, res) => res.redirect('/pane/taskpane.html'));

/** Wrap an async route so a rejection becomes a clean JSON error. */
const route = (handler) => (req, res) => {
  Promise.resolve(handler(req, res)).catch((err) => {
    const status = err.status ?? 500;
    if (status >= 500) console.error(`[${req.method} ${req.path}]`, err);
    res.status(status).json({ error: err.message, code: err.code ?? null });
  });
};

/* ------------------------------------------------------------------ *
 * Health
 * ------------------------------------------------------------------ */

app.get('/api/health', route(async (_req, res) => {
  const body = {
    ok: true,
    keyConfigured: isKeyConfigured(),
    fillMode: config.fillMode,
    modelTier: config.modelTier,
    meter: sd.getMeter(),
  };

  if (isKeyConfigured()) {
    try {
      // GET /v1/sessions is documented as costing zero operations, which makes
      // it the right way to prove a key works without spending anything.
      await sd.listSessions();
      body.apiReachable = true;
    } catch (err) {
      body.apiReachable = false;
      body.apiError = err.message;
    }
  }

  res.json(body);
}));

/* ------------------------------------------------------------------ *
 * Record parsing
 * ------------------------------------------------------------------ */

app.post('/api/parse-record', route(async (req, res) => {
  const { text, templateHtml, allowExtraction = true } = req.body ?? {};
  const parsed = parseRecord(text);

  if (!parsed.needsExtraction) return res.json({ ...parsed, extracted: false });

  if (!allowExtraction) {
    return res.json({ ...parsed, extracted: false, note: 'Free text detected; extraction not requested.' });
  }

  // Extract against the OPEN DOCUMENT's field names, so the record and the
  // template end up speaking the same language. Without this the extractor
  // names keys after the source text's own labels and nothing lines up.
  const templateFields = templateHtml
    ? [...new Set(findPlaceholders(templateHtml).filter((p) => p.field).map((p) => p.field))]
    : [];

  const sessionId = `fillframe-extract-${Date.now()}`;
  const response = await sd.chat({
    message: buildExtractionPrompt(text, templateFields),
    sessionId,
    documentHtml: '<p>record extraction</p>',
  });

  const { record, source, warnings: extractionWarnings } = recordFromExtractionResponse(
    response,
    { parseExtractionTable, extractModelPayload },
  );

  res.json({
    format: 'freetext',
    record,
    warnings: [...parsed.warnings, ...extractionWarnings],
    needsExtraction: false,
    extracted: true,
    extractionSource: source,
    meter: sd.getMeter(),
  });
}));

/* ------------------------------------------------------------------ *
 * Fill
 * ------------------------------------------------------------------ */

app.post('/api/fill', route(async (req, res) => {
  const { templateHtml, record, extraRecord } = req.body ?? {};
  const merged = mergeRecords(record ?? {}, extraRecord ?? {});
  const started = await startFill({ templateHtml, record: merged });
  res.json({ ...started, record: merged });
}));

app.get('/api/fill/:fillId', route(async (req, res) => {
  res.json(await getFillStatus(req.params.fillId));
}));

app.post('/api/fill/:fillId/decision', route(async (req, res) => {
  const { approved, feedback, changeDecisions } = req.body ?? {};
  res.json(await decideFill(req.params.fillId, { approved: Boolean(approved), feedback, changeDecisions }));
}));

/* ------------------------------------------------------------------ *
 * Export
 * ------------------------------------------------------------------ */

app.post('/api/export', route(async (req, res) => {
  const { html, filename = 'FillFrame-output.docx', format = 'docx', options = {} } = req.body ?? {};
  if (!html) throw Object.assign(new Error('Nothing to export: html is required.'), { status: 400 });

  const result = await sd.exportDocument({
    html,
    format,
    options: { filename, ...options },
  });

  // Base64 so the pane can hand it straight to Office.js insertFileFromBase64.
  res.json({
    base64: result.buffer.toString('base64'),
    contentType: result.contentType,
    filename: result.filename ?? filename,
    bytes: result.buffer.length,
    warnings: result.warnings,
    meter: sd.getMeter(),
  });
}));

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

/**
 * Load the local HTTPS certificates -- by READING them, never by installing.
 *
 * office-addin-dev-certs' getHttpsServerOptions() generates a CA and installs
 * it into the Windows trust store, which raises a UAC/security prompt. Starting
 * a dev server should not quietly modify the machine's trust store, and in a
 * non-interactive shell that prompt simply hangs the boot forever.
 *
 * So: read the certs if they are already there, and otherwise print the one
 * command that installs them and carry on over HTTP. Installing stays an
 * explicit, deliberate act by the person at the keyboard.
 */
async function loadHttpsOptions() {
  const certDir = path.join(os.homedir(), '.office-addin-dev-certs');
  const keyPath = path.join(certDir, 'localhost.key');
  const certPath = path.join(certDir, 'localhost.crt');
  const caPath = path.join(certDir, 'ca.crt');

  if (!existsSync(keyPath) || !existsSync(certPath)) {
    console.warn('\n[warn] No local HTTPS certificate found.');
    console.warn('[warn] Word requires HTTPS, so the pane will not load until you run:');
    console.warn('[warn]');
    console.warn('[warn]     npx office-addin-dev-certs install');
    console.warn('[warn]');
    console.warn('[warn] That prompts once to trust a locally-generated CA, then never again.');
    return null;
  }

  try {
    return {
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
      ...(existsSync(caPath) ? { ca: readFileSync(caPath) } : {}),
    };
  } catch (err) {
    console.warn(`\n[warn] Certificates exist but could not be read: ${err.message}`);
    return null;
  }
}

async function main() {
  const httpsOptions = await loadHttpsOptions();
  const server = httpsOptions ? https.createServer(httpsOptions, app) : http.createServer(app);
  const scheme = httpsOptions ? 'https' : 'http';

  server.listen(config.port, () => {
    console.log('');
    console.log(`  FillFrame server running at ${scheme}://localhost:${config.port}`);
    console.log(`  Task pane:  ${scheme}://localhost:${config.port}/pane/taskpane.html`);
    console.log(`  Fill mode:  ${config.fillMode}   Model tier: ${config.modelTier}`);
    const keyProblem = describeKeyProblem();
    console.log(`  API key:    ${keyProblem ? `NOT READY -- ${keyProblem}` : 'configured'}`);
    if (!httpsOptions) {
      console.log('');
      console.log('  [!] Serving over HTTP. Word requires HTTPS for add-ins.');
      console.log('      Run: npx office-addin-dev-certs install');
    }
    console.log('');
  });
}

main().catch((err) => {
  console.error('Failed to start FillFrame server:', err);
  process.exit(1);
});
