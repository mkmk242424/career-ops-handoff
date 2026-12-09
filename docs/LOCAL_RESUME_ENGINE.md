# Local resume engine (Ollama)

Runs **resume / cover-letter / application-answer** generation on a **local Ollama model** instead of
`claude -p`, so the text of your tailored resume never leaves the machine. **Strict local-only**: on
this path there is no Claude fallback — if the local model is down or its output fails validation, the
job parks and retries (and, after repeated failures, raises a "Needs you" task). Triage, evaluation,
search, form-filling and submission are unaffected and keep using whatever `settings.models.provider`
is set to.

> Default is **off** (`models.documents.provider = 'claude-cli'`). Nothing changes until you activate it.

## How it fits the existing pipeline

The resume pipeline is unchanged in shape — the model still only **proposes** a schema-validated plan,
and deterministic code (the fact guard, the 2-page trim loop, the grader) **disposes**. Only the
*provider* behind the documents' LLM calls is swapped:

```
prepare stage → DocumentService.prepareDocuments
                   └─ documents LLM client  ──►  provider:
                        claude-cli (default)  →  claude -p
                        ollama                →  http://localhost:11434/api/chat   ← local, strict
```

The Ollama provider (`packages/llm/src/ollama.ts`) implements the same `LLMProvider` contract as the
Claude one, using Ollama's `format` field for structured (JSON-schema) output, re-validated with zod.
Billing is `metered` with `costUsd: 0`, so the subscription call budget never blocks it.

## Configuration (`settings.models.documents`)

| Field | Default | Meaning |
|---|---|---|
| `provider` | `claude-cli` | `ollama` activates the local engine for documents |
| `ollama.endpoint` | `http://localhost:11434` | Ollama server |
| `ollama.model` | `mistral:7b` | the writing model (set after benchmarking) |
| `ollama.visionModel` | `qwen2.5vl:7b` | vision model for reference-layout analysis |
| `ollama.numCtx` | `8192` | context window (`options.num_ctx`) |
| `ollama.keepAlive` | `5m` | how long the model stays resident |

Set these in the dashboard **Settings** page (they live in the `settings` row).

## QA gate

On the local path, every resume passes an independent QA check (`documents/validate.ts`) **before**
it is saved or the application advances: page count ≤ 2, required sections present, fact guard clean,
and job-keyword coverage. A failure throws before any document row is written, so the stage regenerates
on retry; persistent failure becomes a human task. A broken resume never continues into the workflow.

## Reference-resume layout replication

Reproduce a reference resume's visual design as a reusable template (same `{{PLACEHOLDERS}}` contract
as `config/cv-template.html`, so the renderer is unchanged). Design is kept separate from content.

```bash
# Seed a template from the built-in defaults (reproduces the current design) — offline, no model:
npm run resume:template -- --seed --name default

# Analyze a reference IMAGE with the local vision model and build a matching template:
npm run resume:template -- path/to/reference.png --name default

# From a PDF (needs `pdftoppm` on PATH to rasterize page 1):
npm run resume:template -- resume/Mathew_Kasbarian_AI_Engineer_Resume.pdf --name default
```

Output: `config/templates/<name>.html` + `config/templates/<name>.layout.json`. The layout JSON is a
`LayoutSpec` (page size, margins, fonts/sizes, colors, section order, bullet style, dividers). The
renderer's page geometry comes from `layoutToPageSpec(spec)`, defaulting to the current letter / 0.6in.

## Benchmarking models

Not a pipeline dependency and not run automatically. Run it once when the GPU is free to pick the
writing model for your hardware:

```bash
npm run bench-resume -- --models mistral:7b,qwen2.5vl:7b
```

For each model it runs one real tailor call (actual prompt + `TailorPlan` schema) and records latency,
structured-output validity, output tokens, tokens/sec and resident VRAM. Results and a recommendation
land in `data/benchmarks/<timestamp>.json`.

## Activation checklist

1. Have a model ready in Ollama (`ollama list`). The RTX 3070 (8 GB) fits ~7B models; a 30B will not.
2. `npm run resume:template -- --seed` (or analyze your reference) to confirm the template.
3. `npm run bench-resume` → set `models.documents.ollama.model` to the winner.
4. Set `models.documents.provider = 'ollama'` in Settings.
5. Run one application and inspect `output/cv-*.pdf`. Confirm the `llm_calls` rows for the documents
   are the local model (no `claude-cli:` prefix). **Submission is still gated by human approval.**

## Hardware notes (this machine)

- Installed Ollama models include `mistral:7b` and `qwen2.5vl:7b` (vision). No 30B model is installed,
  and a 30B would not fit 8 GB VRAM.
- If another process is holding the GPU, Ollama falls back to CPU (much slower) or fails to load —
  free VRAM before benchmarking. 7B models are near-deterministic at the default temperature (0.2).
