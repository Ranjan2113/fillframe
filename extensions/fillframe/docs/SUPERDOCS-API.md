# SuperDocs API — verified contract notes

Source: `https://docs.superdocs.app/llms-full.txt` (556 KB, 6042 lines), read **raw**, not
via a summarizer. Line numbers below refer to that file as fetched 2026-08-19.

This file exists because an AI summary of the same document got five things wrong. Anything
in here was copied out of a code block or a spec table in the source, not paraphrased.

---

## Base + auth

```
Base URL : https://api.superdocs.app
Header   : Authorization: Bearer sk_YOUR_API_KEY
```

Keys are `sk_` + 32 hex. Every route except `/health` needs the header.

**Cheapest key check: `GET /v1/sessions` — costs 0 operations** (L81). Use this for our
health endpoint.

> **Trap.** `/v1/users/*` (profile, usage, limits) **rejects `sk_` API keys with 401** — those
> are web-app-session-token routes only (L2622). Do **not** call `/v1/users/me/usage` to read
> quota. Quota comes back in the `usage` block on every `/v1/chat` and `/v1/chat/async`
> response instead.

---

## POST /v1/chat — synchronous edit

Request:

```json
{
  "message": "string",
  "session_id": "string",
  "document_html": "string (optional)",
  "model_tier": "core|turbo|pro|max (optional)",
  "thinking_depth": "fast|balanced|deep (optional)",
  "response_mode": "compact|full (optional)"
}
```

Response:

```json
{
  "response": "string",
  "document_changes": { "updated_html": "string" },
  "usage": {
    "monthly_used": 44, "monthly_limit": 500, "monthly_remaining": 456,
    "was_billable": true, "subscription_tier": "free"
  }
}
```

**Session document persistence (L1437).** The server keeps the document between turns. Send
`document_html` only to *load* it the first time, *replace* it wholesale, or *sync* edits made
outside chat. Follow-up turns send `message` + `session_id` alone.

**`data-chunk-id` (L1439, L1475).** Returned HTML carries `data-chunk-id` attributes. These are
what make targeted edits possible. *"Don't programmatically strip, modify, or reformat it."*
→ Our fingerprint/diff code must **preserve `data-*` attributes**, never sanitize them away.

---

## POST /v1/chat/async — the HITL path we use

Request adds `approval_mode: "auto_apply" | "ask_every_time"`. Returns `{ job_id, status }`.

### GET /v1/jobs/{job_id}

Statuses (L4421-4428): `pending`, **`in_progress`** (not "processing"), `awaiting_approval`,
`completed`, `failed`, `cancelled`.

On `completed`, everything is nested under **`result`** (L4396) — *not* at the top level:

```json
{
  "job_id": "...",
  "status": "completed",
  "result": {
    "response": "...",
    "session_id": "...",
    "document_changes": { "updated_html": "...", "version_id": "...", "changes_summary": "..." },
    "usage": { "monthly_used": 44, "monthly_limit": 500, "monthly_remaining": 456,
               "was_billable": true, "subscription_tier": "free" }
  }
}
```

On `failed`, read top-level **`error`**.

### `awaiting_approval` has TWO flavours — branch on `metadata.awaiting_kind` first (L5372)

| `awaiting_kind`    | Meaning                    | Resume with                              |
| ------------------ | -------------------------- | ---------------------------------------- |
| `"continue_prompt"` | Large edit paused, no `pending_changes` | `POST /v1/chat/{session_id}/continue` `{job_id, continue: true}` |
| anything else      | HITL change review         | read `metadata.pending_changes` → `/approve` |

**Calling `/approve` on a `continue_prompt` pause returns `409`, and vice-versa (L5377).**

### `metadata.pending_changes[]` — exact shape (L5384, typed at L5513)

```ts
type ProposedChange = {
  change_id: string;
  operation: "edit" | "create" | "delete";
  chunk_id: string | null;
  old_html: string | null;          // populated for edit + delete
  new_html: string | null;          // populated for edit + create
  ai_explanation: string;
  insert_after_chunk_id: string | null;   // create only
};
```

Each entry also carries `batch_id` and `batch_total` (L5751). This is **better than expected**:
`old_html`/`new_html` give us a real before/after diff per change for free — no diffing the
whole document.

---

## POST /v1/chat/{session_id}/approve

> **The documented integration trap (L5401).** Top-level `approved` is **required on every
> shape**, including batches. Sending `{job_id, changes:[...]}` without it → **`422`**.

Three legal shapes:

```jsonc
// single
{ "job_id": "...", "change_id": "ch_1", "approved": true }

// batch, same decision for all
{ "job_id": "...", "approved": true, "changes": [{"change_id":"ch_1"}, {"change_id":"ch_2"}] }

// batch, per-change decisions
{ "job_id": "...", "approved": true,
  "changes": [{"change_id":"ch_1","approved":true}, {"change_id":"ch_2","approved":false}] }
```

Deny carries `feedback`: `{ job_id, change_id, approved: false, feedback: "..." }`.

`job_id` is required and was **missing from the summarized version** of these docs.

On reload, `metadata.pending_batch_decisions` maps already-decided `change_id`s so you can
render only the undecided remainder (L5771).

---

## POST /v1/documents/export

One of `html` / `session_id` / `upload_id` is required. `format` defaults to `"docx"`.

`options`: `paper_size` (Letter default), `orientation`, `margins` (`narrow|normal|wide|custom`),
`custom_margins_inches`, `filename`, `embed_images`, `watermark_text`, `watermark_opacity`.

Response is a **binary** body. `Content-Disposition` carries the filename. Non-fatal problems
arrive in the **`X-Export-Warnings`** header as base64-encoded JSON (L1670) — we surface these
rather than swallowing them.

---

## Billing (L233, L3821)

Free tier = **500 operations/month**. Billable: edits, creates, deletes, searches, context
analysis, template loads. **Not** billable: viewing sessions, basic conversation, failed
requests, **denied review-mode changes**.

So rejecting a proposed fill in our review step costs nothing.

---

## Behavioural findings from live runs

These came out of actually calling the API, not from the docs. They cost
operations to discover, so they are written down.

### 1. Intent classification will silently reject a rule-heavy prompt

SuperDocs decides *what kind of request this is* before it edits. A prompt that
opens with a wall of rules can fail that classification, and when it does the
API returns **HTTP 200 with the document completely untouched** plus a reply like:

> "I'm sorry, I didn't quite catch what you need help with."
> "I wasn't able to determine an action for that request."

This happened on **7 of 10 records** on the first recorded run. There is no error
status, no exception, and `document_changes.updated_html` is present and
well-formed — it is simply the input, unchanged. Nothing but a content check
catches it.

**Fix:** open with a plain edit imperative in their Add / Change / Rebuild
vocabulary ("Change this document: replace each placeholder with...") and let
the rules follow as qualifications. Their agent-editing playbook says to phrase
it "the way you'd tell a colleague" — that is load-bearing advice, not style.

### 2. `model_tier: "core"` claims success and edits nothing

Even after the prompt was fixed, `core` returned:

> "I have updated the engagement letter template with the record details,
> resolved the conditional blocks, and maintained the original document structure."

...with the document **byte-identical to the input**. It asserts the edit
confidently and does not perform it.

The same record on `model_tier: "pro"` with `thinking_depth: "deep"` filled
correctly on the first attempt.

**This matters for cost reasoning:** billing is per *request*, not per tier
(most requests = 1 operation). So `core` is not cheaper than `pro` — it is the
same price and it silently fails. Defaulting to `core` to "save money" saves
nothing and costs correctness. FillFrame defaults to `pro` + `deep` for this
reason. `deep` is noticeably slower (tens of seconds per document).

### 3. The model routinely ignores a requested JSON reply format

Asked to end its reply with a fenced `{ "filled_html": ..., "gaps": [...] }`
block, it usually does not. Live runs came back with a one-line prose
confirmation and no JSON at all (`modelPayloadParsed: false`).

This is precisely why FillFrame's gap list is built from a deterministic re-scan
of the output HTML and treats the model's JSON as optional enrichment. Had the
gap list depended on that block, it would have been empty on the very first live
call while a real unfilled field sat in the document.

---

## Corrections this file makes to the first (summarized) reading

| # | Summary said | Truth |
| - | ------------ | ----- |
| 1 | `pending_changes: [{chunk_id, proposed_html}]` | `{change_id, operation, chunk_id, old_html, new_html, ai_explanation, insert_after_chunk_id}` |
| 2 | approve body `{approved, feedback, changes}` | **`job_id` required**; top-level `approved` required or 422 |
| 3 | job returns `response_text` + top-level `document_changes` | everything nested under `result` |
| 4 | status `processing` | `in_progress` |
| 5 | read quota from `/v1/users/me/usage` | that route 401s on `sk_` keys; read `usage` off chat responses |

Plus two things the summary omitted entirely: the `awaiting_kind` fork (409 if you guess wrong)
and the "don't strip `data-chunk-id`" rule.
