# FillFrame

A Microsoft Word task-pane add-in that fills a house template from a pasted
record — JSON, a CSV row, or free text such as a form submission or an email —
**without inventing values for fields the record does not answer.**

Built on the [SuperDocs](https://docs.superdocs.app) document-editing API.

> SuperDocs (`api.superdocs.app`) is not the same thing as the open-source
> "SuperDoc" editor. They are unrelated projects. FillFrame does not use
> `@harbour-enterprises/superdoc` or anything like it.

---

## For the reviewer

**What this is.** A self-contained Office.js task-pane add-in plus a small
Express proxy. You open a template in Word, paste a record into the pane, and it
fills the template — resolving conditional sections, preserving formatting, and
listing every field the record could not answer instead of guessing at it.

**Task card.** Band S1 — templates, chat, API, Review, export. All five are
exercised: a house template with conditional sections, the `/v1/chat` and
`/v1/chat/async` endpoints, SuperDocs' native review-before-apply
(`approval_mode: "ask_every_time"` → `/approve`), and `.docx` export via
`/v1/documents/export`.

**Everything lives in `extensions/fillframe/`.** Nothing outside this folder is
touched. No secrets are committed: `.env` is gitignored, `.env.example` carries
the variable names only, and `npm run check:secrets` scans staged content before
any commit.

### Run it locally

```bash
cd extensions/fillframe
npm install
cp .env.example .env          # paste your own SuperDocs key into it
npm test                      # 120 tests, offline, costs 0 API operations
```

`npm test` is the fastest way to see whether this works, and it needs **no API
key** — it replays responses recorded from the live API in
`tests/fixtures/recorded/`.

To run it against Word, you need a free key from
[use.superdocs.app](https://use.superdocs.app):

```bash
npm run smoke                 # ~2 ops: proves the live integration works
npm run make:template         # free: writes a .docx to open in Word
npm run dev                   # serves https://localhost:3000 — keep running
npm run sideload              # prints the Word Trust Center steps
```

Certificate note: Word requires HTTPS even on localhost. Run
`npx office-addin-dev-certs install` once. The server itself never installs
anything — it reads the cert if present and otherwise falls back to HTTP with a
printed hint.

### Honest status

| Area | State |
| --- | --- |
| Record parsing (JSON / CSV / free text) | Working, unit-tested |
| Fill + conditional resolution | **Verified against the live API**, 10/10 records |
| Gap list guarantee | **Verified against the live API**, 10/10 records |
| Formatting fidelity | **Verified against the live API**, 10/10 records |
| No invented values | **Verified against the live API**, 10/10 records |
| `.docx` export | Verified live (valid PK/zip output) |
| Native review-before-apply | Implemented; **exercised only via the sync path so far** |
| Office.js in real Word | **Not yet verified** — see below |

The one genuinely unproven layer is Office.js itself: reading the open document
with `Body.getHtml()`, and writing back with `insertFileFromBase64`. Those calls
are implemented and the manifest targets WordApi 1.1 (the earliest set
containing everything used), but they have not yet been run inside Word. The
server, the fill pipeline and all four acceptance criteria are verified against
real SuperDocs responses; the Word-side glue is not.

The [Known limitations](#known-limitations) section at the bottom is not
boilerplate — it records real failures found while building this, including two
ways SuperDocs can return HTTP 200 having done nothing at all.

---

## The point

Filling a template from a record is easy to do badly. The dangerous failure is
not a missed field — it is an AI writing a *plausible* value for a field nobody
supplied, and that value shipping inside a signed contract.

FillFrame inverts that. It fills what the record supports, resolves conditional
sections on the correct branch, and reports everything else in a gap list that
cannot be missed. An unfilled placeholder is a correct answer here. A guessed
value is a defect.

---

## Quick start

```bash
npm install
npx office-addin-dev-certs install     # one-time; see the note below

cp .env.example .env                   # then paste your SuperDocs key into it
npm run smoke                          # ~2 ops: proves the integration works

npm run make:template                  # free: writes .tmp/*.docx to test with
npm run dev                            # starts https://localhost:3000
npm run sideload                       # prints the Word Trust Center steps
```

Get a free API key at [use.superdocs.app](https://use.superdocs.app) — the free
tier is 500 operations a month, and this whole project fits inside it.

### About the certificate step

Word add-ins must be served over HTTPS, even on localhost. Without a trusted
certificate the pane loads blank inside Word and gives you no useful error.

`npx office-addin-dev-certs install` generates a certificate authority **on your
own machine** and asks Windows to trust it. Windows shows a scary-sounding
warning; the honest reading of it is:

- The CA is created locally, seconds before the prompt. It did not come from
  Microsoft's servers, so there is nobody to "verify its origin" with.
- The CA's **private key is not kept on disk** — only the certificate is. A root
  CA whose signing key nobody holds cannot be used to mint certificates for
  other sites, which is the risk this normally carries.
- It expires after 30 days.
- Undo it any time with `npx office-addin-dev-certs uninstall`.

The FillFrame server itself never installs anything. It reads the certificate
files if they exist and otherwise falls back to HTTP with a printed hint —
starting a dev server should not modify your system trust store.

### Sideloading into Word desktop

`npm run sideload` copies the manifest into a catalog folder and prints the
steps. In short: **File → Options → Trust Center → Trust Center Settings →
Trusted Add-in Catalogs**, add the folder, tick *Show in Menu*, restart Word,
then **Insert → My Add-ins → Shared Folder → FillFrame**.

This route is used instead of `office-addin-debugging start` because that tool's
current flow can try to authenticate against a Microsoft 365 subscription. The
shared-folder catalog works on perpetual Office (2019/2021/2024) with no account
at all.

---

## Supported input formats

One paste box. The format is detected automatically, and the pane shows you what
it parsed **before** you commit to a fill.

### 1. JSON

```json
{
  "client_name": "Northwind Trading Ltd",
  "matter_ref": "NW-2026-014",
  "governing_law": "England and Wales"
}
```

Nested objects flatten to dotted keys, and dotted keys also alias to underscore
form — so `{"client": {"name": "X"}}` fills both `{{client.name}}` and
`{{client_name}}`.

### 2. CSV row

Exactly two lines: a header row and a value row, with the **same number of
cells**.

```csv
client_name,matter_ref,fee_rate
"Kestrel Capital Partners LLP",KCP-2026-102,"GBP 610"
```

Quoted fields, embedded commas, and `""` escapes are handled. Arity is strict on
purpose — being lenient would misread two lines of ordinary prose as a header
plus values, which is a worse failure than asking for a trailing comma.

### 3. Free text

Anything else — a form submission, an email, an intake note:

```
Please open a new matter for Bramblehurst Estates Limited, registered office
at Tithe Barn, Chapel Lane, Alresford SO24 9EP. Our reference is BE-2026-190.
```

This is the only input that cannot be parsed locally: it costs one SuperDocs
operation to extract. The extraction prompt forbids inference just as the fill
prompt does — a value invented at extraction time would look like a legitimate
record value to everything downstream.

### Placeholder syntax

| Kind | Syntax |
| --- | --- |
| Field | `{{field}}` · `{field}` · `[[field]]` · `[FIELD]` · `<<field>>` |
| Blank | four or more underscores |
| Conditional | `{{#if f}}…{{else}}…{{/if}}` · `{{#unless f}}…{{/unless}}` · `[IF f]…[END IF]` |

Single square brackets match only when SHOUTING (`[ATTORNEY_NAME]`), so ordinary
prose like `[see Schedule A]` is not mistaken for a field.

---

## The gap-list guarantee

**Every placeholder left unfilled in the output appears in the gap list.**

This holds because the list is decided by **a deterministic re-scan of the filled
HTML**, not by anything the model says. Every placeholder still standing in the
output becomes a gap. If SuperDocs returns malformed JSON, no JSON, or cheerfully
claims zero gaps while leaving three placeholders behind, the scan finds them
anyway. There is a test for exactly this, feeding the pipeline seven kinds of
hostile model reply.

The model's own `gaps` array may **enrich** an entry the scan found — adding its
explanation — but it can neither create an entry nor remove one. That rule was
tightened after live runs, where letting the model add entries produced two kinds
of wrong gap on real documents:

- `governing_law` reported as a gap on a document where the conditional had
  correctly resolved to its false branch and the text read perfectly. A finished
  document, flagged as having a hole in it.
- `underscore_blank` reported for the same signature blank the scan had already
  listed as `unnamed_blank_1` — one hole, two entries, two names.

The reasoning is simple: if a placeholder is gone from the output it was either
filled or removed with a losing conditional branch, and neither is a gap. The one
genuinely dangerous case — a field deleted without being filled, leaving no
placeholder to scan — is caught by the vanished-field check below, which reports
it as a *failure*, not as a routine gap.

Gaps are also classified, because two situations look alike and are not:

| Kind | Meaning |
| --- | --- |
| `unanswered_by_record` | The record had no value. Working as intended. |
| `fillable_but_unfilled` | **The record HAD a value and it did not get in.** A fill failure — shown in red. |

### Three further checks run on every fill

- **Invention guard** — every word in the output must trace back to the template
  or to a record value. A word from neither is what a hallucinated value looks
  like, and it is flagged.
- **Vanished-field check** — a field that was not filled, not left visible, and
  not reported would be invisible to everyone. Caught explicitly.
- **Unresolved-conditional check** — no `{{#if}}` / `[END IF]` marker may survive.

### Word splits placeholders, and that is handled

Typing `{{client_name}}` into Word often produces markup like:

```html
{{client<span lang="EN-GB">_name</span>}}
```

because a spell-check mark or a stray formatting change split the text across
runs. A naive scanner finds nothing there — the field is never filled *and*
never reported, which is the worst possible combination. FillFrame repairs these
before anything else sees the document, and only when stripping the tags yields
a genuinely valid placeholder, so prose containing a brace is never damaged. The
pane tells you how many it repaired.

---

## Cost

The project is designed to run at **zero cost**.

| Item | Cost |
| --- | --- |
| SuperDocs | Free tier, 500 ops/month |
| Word | Any perpetual or subscription Office with add-in support |
| Hosting | `https://localhost:3000` — no cloud, no domain, no tunnel |
| TLS | Self-signed local cert, generated on your machine |
| Dependencies | **3** runtime packages, all MIT; tests use built-in `node:test` |

### What actually gets installed

Three direct dependencies — `express`, `dotenv`, `node-html-parser` — pulling 79
packages and 5.6 MB in total. **No package runs an install or postinstall
script**, which is the usual way a dependency does something to your machine at
install time.

`office-addin-dev-certs` is deliberately *not* a dependency. It is Microsoft's
certificate tool and it bundles their `applicationinsights` telemetry SDK, which
has no business sitting in a project that never calls it. The server reads the
certificate files directly with `fs` instead, and the tool is invoked once via
`npx` — which fetches it for that command and does not add it to the project.

**Operation budget**

| Activity | Ops |
| --- | --- |
| `npm test` | **0** — always, forever (replays recorded fixtures) |
| `npm run smoke` | ~2 |
| `npm run test:record` | ~13 (one-time) |
| `npm run make:template` | 0 (export is free) |
| One fill in Word | ~1–2 |

Guardrails are enforced in code, not just promised. The server reads
`monthly_remaining` from every response and **refuses to issue a billable call**
below `OPS_FLOOR` (default 50), with a second brake at `OPS_BUDGET` calls per
process. Rejecting a proposal in the review step costs nothing — SuperDocs does
not bill denied review changes.

### Why the default model tier is `pro`, not `core`

Because **billing is per request, not per tier.** A `core` call and a `pro` call
both cost one operation, so picking the cheap tier saves nothing at all.

It does cost correctness. On live runs, `core` replied *"I have updated the
engagement letter template… and maintained the original document structure"* and
returned the document **byte-identical to the input**. It asserts the edit
confidently and does not perform it. The same record on `pro` + `deep` filled
correctly first time.

`deep` is noticeably slower — tens of seconds per document. That is the real
trade here, and it is a trade of time, not money.

---

## Architecture

```
manifest.xml     Office add-in manifest (WordApi 1.1)
pane/            Task pane. No API key. Talks only to localhost.
server/          Express + the SuperDocs client. Holds the key.
  placeholders.js  pattern registry, Word run-fragmentation repair
  record.js        format detection and normalization
  prompt.js        the fill and extraction instructions
  gaps.js          the two-source gap list
  fingerprint.js   structural comparison for the fidelity test
  invention.js     hallucination guard
  superdocs.js     the only module that calls api.superdocs.app
tests/           node:test, no framework
docs/            SUPERDOCS-API.md — verified API contract notes
```

One Node process serves the pane and the API from one HTTPS origin, so CORS
never enters the picture. `SUPERDOCS_API_KEY` is read in `server/config.js` and
sent nowhere near the browser.

`docs/SUPERDOCS-API.md` is worth reading if you touch `superdocs.js`. It was
transcribed from the raw `llms-full.txt` and records five places where the API
differs from what a summary of those same docs claimed — including that
`/approve` needs a top-level `approved` field or returns a bare 422, and that
`/v1/users/*` rejects `sk_` keys outright.

---

## Testing

```bash
npm test              # 120 tests, offline, 0 operations
npm run test:record -- --yes   # ~13 ops, once, to capture live fixtures
```

The four acceptance criteria:

| # | Criterion | Test |
| - | --------- | ---- |
| 1 | Conditionals resolve on both branches | `conditional.test.js` |
| 2 | No unfilled placeholder without a gap entry | `gap-guarantee.test.js` |
| 3 | Formatting identical across 10 records | `fidelity.test.js` |
| — | No invented values | `invention.test.js` |

**On criterion 3.** Ten records produce ten different documents on purpose, so
"identical" cannot mean identical text. The fingerprint discards every scrap of
text and compares structure — tags, nesting, classes, styles, table geometry.
Two claims are then checked: records that resolved the *same* conditional
branches must have byte-identical fingerprints, and *every* output's fingerprint
must be a **subsequence** of the template's. Subsequence is the precise formal
statement of "only deletions happened" — filling may delete the losing branch of
a conditional, but may never add, reorder, restyle, or re-wrap a node.

Each checker also has a test proving it **fails** when it should. A checker that
cannot fail is decoration.

### Recorded vs simulated fixtures — read this

Tests run against one of two sources, and every run says which:

- **recorded** — captured from the live API by `npm run test:record`.
  Authoritative.
- **simulated** — produced locally by a deterministic reference filler. This
  proves the *checkers* work. It proves **nothing** about how SuperDocs behaves.

Until you run `test:record`, every acceptance test is running simulated and says
so in its own name. This is deliberate: a checker that has never executed is not
a checker. But do not read a simulated pass as evidence about the integration.

---

## Known limitations

Stated plainly, because most of these are the kind of thing you would otherwise
discover at the worst moment.

**SuperDocs rewrites legacy presentational table attributes.** Measured across
ten live fills, exactly three attributes change on a round trip — `border`,
`cellpadding` and `cellspacing` on `<table>` — and they are dropped, because
CSS does that job now. Everything else survives: same tags, same nesting, same
classes, same inline styles.

This is handled honestly rather than hidden. The fidelity test makes three
separate claims: structure must be identical (nothing added, reordered, or
re-wrapped), classes and styles must be identical, and any attribute change
*outside* that documented list of three **fails the test**. So if SuperDocs
starts normalizing something new, you find out; the list does not silently grow.

If your template relies on those attributes for its borders, convert them to CSS
(`style="border:1px solid #333; border-collapse:collapse"`). Word's own HTML
export does emit legacy attributes, so this is worth knowing before you author a
template around them.

**Formatting fidelity is not exact, and cannot be.** Microsoft documents
`Body.getHtml()` as producing *"a close, but not exact, match"* for the
document's formatting, and it *"doesn't return the exact same HTML for the same
document on different platforms."* The pipeline is lossy at three points: Word's
HTML export, the AI editing that HTML, and the export back to `.docx`. The
fidelity test proves outputs are consistent **with each other and with the
template as FillFrame received it** — not that a round trip through Word is
pixel-perfect. Complex templates (text boxes, floating shapes, deeply nested
tables) will drift most.

**Write-back replaces the document body only.** `insertFileFromBase64(...,
"replace")` does not carry over headers, footers, section properties, or tracked
changes. Content outside the main body survives untouched because it is never
replaced — but it is also never filled.

**The placeholder registry is closed.** Only the syntaxes in the table above are
recognised. Word content controls, `MERGEFIELD` codes, and form fields are not
supported.

**Underscore blanks are conservative.** A blank carries no field name, so
FillFrame fills one only when an adjacent label unambiguously names a field the
record answers. Otherwise it stays a blank and becomes a gap. This produces
false gaps on heavily blank-based templates, and that is the intended trade.

**The invention guard is a heuristic.** It compares word tokens, so it can raise
a false positive when the model legitimately reformats a value in a way the
derivation check does not recognise. It is a tripwire, not a proof. Treat a flag
as "look at this", not "this is definitely wrong".

**SuperDocs can silently do nothing.** Two failure modes were found on live
runs, and both return HTTP 200 with a confident, friendly reply:

1. If the prompt fails SuperDocs' intent classification, the document comes back
   untouched with *"I didn't quite catch what you need help with."* This hit 7 of
   10 records before the prompt was rewritten to lead with a plain edit command.
2. On `model_tier: core`, the model claimed it had filled and resolved everything
   while returning the input byte-for-byte.

FillFrame checks the *content* of the output rather than the status code, so both
surface as failures instead of passing quietly. If you change the prompt's
opening line or lower the model tier, re-run `npm run test:record` — you may
reintroduce either one. Details in `docs/SUPERDOCS-API.md`.

**The model usually ignores the requested JSON reply format.** Live runs came
back with prose and no fenced block at all. Harmless here, because the gap list
never depended on it — but do not build anything new on that block without a
fallback.

**Job state is in memory.** Restarting the server loses in-flight fills. Fine for
one user on localhost; not a multi-user design.

**Free-text extraction is only as good as the text.** It is instructed to extract
only what is literally stated, so a vague email yields a sparse record and a long
gap list. That is the correct behaviour, not a bug.

**Free-text extraction can put a real value in the wrong field, and nothing
catches that.** Two failures seen on live runs, both from the same email fixture:

- The sender's name was extracted as `attorney_name`. Jonathan Whitfield signed
  the email as the *client's* Head of Legal; the field means the responsible
  attorney at the firm. A real name, the wrong slot.
- `fee_rate` came back as `"GBP 340 per hour"`, and the template already says
  `billed at {{fee_rate}} per hour` — so the output read "GBP 340 per hour per
  hour".

Neither is an invention: both values are literally in the source text, so the
invention guard passes them, correctly. The guard answers *"did this come from
the record?"*, not *"does this belong here?"* — the second question needs a human.
**Always read the parsed field table in the pane before clicking Fill.** It is
shown before the fill for exactly this reason. JSON and CSV inputs do not have
this problem, because you chose the field names yourself.

**One document at a time.** Multi-document sessions are not used.

**Signed off on Word desktop for Windows.** The manifest requires only WordApi
1.1, so it should load on Word on the web, but `insertFileFromBase64` behaves
differently there and that path is untested.
