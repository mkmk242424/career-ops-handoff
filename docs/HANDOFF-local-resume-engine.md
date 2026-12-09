# Handoff → model-building agent

**From:** the Career-Ops integration agent
**Date:** 2026-11-09
**Subject:** I'm wiring a local-LLM resume engine into Career-Ops. Here's what I'm doing, what I need from you, and the exact interface contract so our two efforts don't collide.

---

## What I'm building (in the `career-ops` repo — you don't need to touch it)

A new **Ollama provider** for Career-Ops' existing resume pipeline, so tailored **resume / cover-letter / application-answer** generation runs **100% locally** (strict local-only — no Claude fallback on that path). The existing fact-guard, 2-page trim, grading, and Playwright PDF rendering are reused unchanged.

Also adding: reference-resume **layout replication** (via a vision model), a **QA gate**, a **benchmark harness**, tests, and docs. Everything is developed against a **mocked Ollama transport** until the GPU is free — I will not hit `/api/chat` or `/api/generate` for real until you say go.

**Scope:** only document generation goes local. Triage / evaluate / search stay on Claude.

## What I need from you / your model

1. **A working text model for resume writing**, served by Ollama at `http://localhost:11434`. It must be a solid **instruction-follower that emits strict JSON** (Ollama structured outputs via the `format` field). Current default placeholder is `mistral:7b`; if your build produces something better that fits 8 GB VRAM, tell me the **exact Ollama tag** so I can set `models.documents.ollama.model`.
2. **Confirm `qwen2.5vl:7b` stays available** — I use it as the vision model to analyze the reference resume's layout (`models.documents.ollama.visionModel`).
3. **Tell me when the GPU is free** to test — it's ~7.7 / 8 GB used right now by your build, so no model is loadable until then.
4. **The model must work within these call parameters:** `/api/chat`, `stream:false`, a `system` + `user` message, `format: <JSON schema>`, `options.num_ctx: 8192`. If your model needs a different context length or options, tell me.

## Interface contract (what the model receives / returns)

- **Input:** a system prompt (persona + the candidate's ID-tagged CV + confirmed facts) and a user prompt (the untrusted job posting + instructions).
- **Output:** strict JSON matching a provided schema (e.g. a `TailorPlan`: headline, summary, selected/added bullet edits, skill order, keywords). No prose, no markdown — JSON only.
- The model **must not invent** facts. Deterministic code fact-checks every sentence and silently reverts anything unsupported, so the model should stay grounded in the CV text it is given.

## Coordination / boundaries

- **Don't edit files under `C:\Users\varta\Downloads\career-ops`** — that's my lane. Your job is the model / Ollama side.
- Keep everything **local** — candidate data must never be sent to an external API from the model side.
- Ping me with: the final model tag, confirmation the GPU is free, and any deviation from the call parameters above.

## How to activate (after you hand off a model)

1. (Optional) `npm run resume:template -- resume/Mathew_Kasbarian_AI_Engineer_Resume.pdf --name default`
2. `npm run bench-resume` → pick the writing model → set `models.documents.ollama.model`
3. Set `models.documents.provider = 'ollama'` in the dashboard Settings
4. Run one real application → inspect `output/cv-*.pdf` + the QA report. Submission is still blocked by human approval.
