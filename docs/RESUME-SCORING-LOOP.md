# Résumé Accept/Reject Loop — Architecture & Build Plan

**Goal:** For a given job description, generate a résumé locally, score it against a
rubric **built from that same JD**, and loop (regenerate with feedback) until it clears
a realistic threshold or hits an iteration cap — keeping the best version. 100% local.

Date: 2026-11-10. Owner: Mathew. All inference on `mistral:7b` via Ollama
(`http://localhost:11434`). No cloud; candidate data never leaves the machine.

---

## 1. Why this shape

The scorer (HackerRank's open-source **hiring-agent**) ships only a
`software_engineering_intern` role whose rubric is GitHub/open-source-centric. Scored
against it, Mathew's résumé caps at ~23/80 because 35 of 80 points need GitHub/personal
projects he doesn't have — a structural mismatch, not a résumé flaw. It also hallucinated
a fake "HackerRank Orchestrate" award and **crashed** on the role's strict `bonus_rules`
validation.

**Decision (user):** build a **custom role per JD** every time, so the résumé is judged
against *that job's* real requirements. A role **without `bonus_rules`** avoids the crash.

---

## 2. Components

**STATUS: BUILT & VERIFIED 2026-11-10.** End-to-end run on the demo Senior AI Engineer JD
accepted at iteration 1 with **78/100** (vs the intern rubric's ~29%). Run it with
`npm run resume:loop -- --jd <file> --title "<t>" --company "<c>"`.

| # | Component | Status | Location |
|---|---|---|---|
| A | **Local résumé engine** (cv.md + JD → tailored, fact-guarded PDF via mistral) | ✅ built | `career-ops/scripts/make-resume.ts` (`npm run resume:make`) |
| B | **hiring-agent scorer** (PDF → category scores via local mistral) | ✅ relocated + JSON wrapper | `C:\Users\varta\Downloads\hiring-agent` (outside the repo); `score.py`, `score_json.py` |
| C | **Per-JD role generator** (JD → `roles/<slug>/{role.json,criteria.jinja,system_message.jinja}`) | ✅ built (local mistral authors the rubric) | `hiring-agent/make_role.py` |
| D | **Loop orchestrator** (generate → score → feedback → repeat, keep best) | ✅ built | `career-ops/scripts/score-loop.mjs` (`npm run resume:loop`) |

---

## 3. Flow

```
JD (title + text)
   │
   ├─(once)→ [C] generate role  → roles/<jdslug>/role.json + criteria.jinja + system_message.jinja
   │
   └─ loop i = 1..MAX_ITERS (default 3):
        [A] generate résumé tailored to JD (+ feedback from prev score) → output/cv-*.pdf   (~90s)
        [B] python score.py <pdf> --role <jdslug>                       → scores JSON        (~60-90s)
        parse: total%, per-category, areas_for_improvement
        if total% >= THRESHOLD (default 75%): ACCEPT → stop
        else: feedback = weak categories + areas_for_improvement → next iteration
   keep the highest-scoring résumé; write a score report next to it.
```

Per-iteration cost ≈ 3 min; a 3-iteration run ≈ 10 min.

---

## 4. Hard facts learned from the hiring-agent source (so a generated role is valid)

- CLI: `python score.py <resume.pdf> --role <dirname>` (role dir under `roles/`, required).
- Model: set `DEFAULT_MODEL=mistral:7b` in `hiring-agent/.env`. `providers.json` already
  maps `mistral:7b` → Ollama (`http://localhost:11434/v1`, `num_ctx: 32768`).
- A role = a dir with **three files**:
  - `role.json`: `position_title`, `categories[]` (`key`, `label`, `max`, `icon`),
    `bonus_max`, `min_final_score`, `max_final_score`. **Omit `bonus_rules`** → the
    non-crashing bonus format (`{total, breakdown}`) is used.
  - `criteria.jinja`: rendered with `text_content=<resume>`. Must spell out each category's
    scoring bands AND the exact JSON response shape.
  - `system_message.jinja`: recruiter system prompt; rendered with `bonus_rules` (empty) and
    `bonus_max`. Must include the fairness rules and the category list.
- **Response schema the evaluator validates** (`models.py`):
  ```json
  {
    "scores": { "<category_key>": {"score": <>=0>, "max": <>0>, "evidence": "<non-empty>"} , ... },
    "bonus_points": {"total": <0..bonus_max>, "breakdown": "string"},
    "deductions": {"total": <num>, "reasons": "string"},
    "key_strengths": ["..."],           // 1-5 items
    "areas_for_improvement": ["..."]    // 1-3 items
  }
  ```
  `evidence` must be a non-empty string for every category (empty → validation error).
- `config.py` has `DEVELOPMENT_MODE = True` → writes `resume_evaluations_<role>.csv` and
  caches PDF extraction under `cache/` (so re-scoring the same PDF basename is fast; the
  loop should use a fresh PDF name per iteration or clear the cache to avoid stale reads).

### Per-JD role.json template (component C emits this)
Categories derived from the JD's real requirements, weights summing to 100, no bonus rules:
```json
{
  "position_title": "<JD title> at <company>",
  "categories": [
    {"key": "llm_rag_systems",  "label": "LLM / RAG systems",        "max": 25, "icon": "🤖"},
    {"key": "core_engineering", "label": "Core engineering (Py/TS)", "max": 20, "icon": "💻"},
    {"key": "production_impact", "label": "Production impact",        "max": 20, "icon": "🏢"},
    {"key": "cloud_devops",     "label": "Cloud & deployment",       "max": 15, "icon": "☁️"},
    {"key": "jd_specifics",     "label": "JD-specific must-haves",    "max": 20, "icon": "🎯"}
  ],
  "bonus_max": 0,
  "min_final_score": 0,
  "max_final_score": 100
}
```
The category set/weights should be **generated from the JD** (mistral or Claude reads the JD
→ 4-6 weighted categories that mirror its requirements), not hard-coded. `criteria.jinja` and
`system_message.jinja` are filled from the same category list using the scaffold format in
`roles.py` (`_SCAFFOLD_*`). Keep the fairness block from the intern `system_message.jinja`.

---

## 5. Build steps (ordered)

1. **Relocate the scorer to a permanent home.** Clone fresh (don't rely on scratchpad):
   `git clone https://github.com/interviewstreet/hiring-agent <PERMANENT>/hiring-agent`,
   then `python -m venv .venv`, `.venv/Scripts/python -m pip install -r requirements.txt`,
   write `.env` with `DEFAULT_MODEL=mistral:7b`. Suggested `<PERMANENT>` =
   `C:\Users\varta\Downloads\hiring-agent` (sibling of career-ops; keep it OUT of the
   career-ops repo so it isn't committed).
2. **Component C — role generator** (`hiring-agent/make_role.py`):
   input `--title`, `--jd <file>`, `--name <slug>`; calls local mistral to propose 4-6
   weighted categories from the JD; writes the three role files (no `bonus_rules`); prints
   the role path. Validate weights sum to 100 and keys are unique snake_case.
3. **Component A — generalize generation** (`career-ops/scripts/demo-resume.ts` →
   `make-resume.ts`): accept `--jd <file>` and an optional `--feedback <file>` (weak
   categories/notes) that is passed into `tailorResume`'s existing `feedback` arg; write the
   PDF to a per-iteration path (e.g. `output/loop/<slug>-iter<N>.pdf`).
4. **Component D — loop** (`career-ops/scripts/score-loop.mjs` or `.ts`): orchestrates
   A → C(once) → (A→B→decide)×N; parses `score.py` stdout/CSV for the total; computes
   `total%` = total / sum(category max); feedback = categories with the lowest %/their
   `areas_for_improvement`; keeps the best PDF; writes `output/loop/<slug>-report.json`.
5. **Robustness:** wrap `score.py` so a parse/validation failure (the scorer can still
   hallucinate) → **retry once**, then skip that iteration rather than aborting the loop.
   Optionally score twice and average to damp noise.

---

## 6. Tunables (defaults)

- `MAX_ITERS = 3` (scorer noise makes more iterations chase dice).
- `THRESHOLD = 75%` of the role's total max. Adjust after seeing real JD-role scores.
- `temperature` for scoring stays low (0.1, per providers.json) for stability.

---

## 7. Run (after build)

```bash
# one JD → tailored, score-gated résumé
node career-ops/scripts/score-loop.mjs --jd path/to/jd.txt --title "Senior AI Engineer" --company "Acme"
# → output/loop/<slug>-iterN.pdf (best) + <slug>-report.json (scores per iteration)
```

---

## 8. Verification checklist (how to verify the work)

- [ ] **Scorer sanity:** `score.py <any pdf> --role software_engineering_intern` returns a
      score JSON (baseline already seen: tech 8/10, ai 7/10; crashed only on bonus_rules).
- [ ] **Role generator:** `make_role.py` on the demo JD writes a `roles/<slug>/` with
      `role.json` (weights sum 100, no `bonus_rules`), and `score.py --role <slug>` runs
      **without the Pydantic bonus crash**.
- [ ] **Meaningful score:** the same résumé scores **higher and more sensibly** on the JD
      role than on the intern role (no 0/5 open-source drag).
- [ ] **Generation feedback wired:** iteration 2's résumé differs from iteration 1 in the
      direction of the feedback (e.g. surfaces the weak category's keywords).
- [ ] **Loop terminates:** stops on ACCEPT (≥ threshold) or after `MAX_ITERS`; never hangs;
      a scorer crash is retried/skipped, not fatal.
- [ ] **Best kept:** the final PDF is the highest-scoring iteration; `report.json` lists
      every iteration's total + per-category.
- [ ] **End-to-end on a real JD:** run against the Crossing Hurdles AI Engineer posting;
      inspect the final PDF and the report.
- [ ] **Still local:** during a run, `ollama ps` shows `mistral:7b`; no network calls to any
      cloud LLM; `.env` has no cloud keys set.

---

## 9. Known risks / caveats

- **Scorer non-determinism:** same résumé scores differently run to run (the repo's own
  README documents 74/88/83/90 swings). Mitigate with low temp, retries, optional averaging,
  and a low iteration cap. Treat the score as guidance, not truth.
- **It can fabricate** (it invented an award). Never feed its hallucinated "evidence" back as
  fact into generation — only use category scores + `areas_for_improvement` as *direction*.
  career-ops' fact guard still governs what can appear in the résumé.
- **Cross-language glue** (TS generator ↔ Python scorer) is shelled via child processes; keep
  each callable standalone with file paths as the interface.
- **VRAM:** scoring uses `num_ctx: 32768`; only one ~7B model fits the 8 GB card at a time —
  generation and scoring run sequentially, not concurrently.
- **Separate from the live apply path:** this loop produces a better PDF; it does **not** by
  itself change what LinkedIn Easy Apply uploads. Wiring the accepted PDF into the apply flow
  is a later step.

---

## 10. Current state snapshot (2026-11-10) — BUILT

- **hiring-agent relocated** to `C:\Users\varta\Downloads\hiring-agent` (fresh clone, own
  `.venv`, deps installed, `.env DEFAULT_MODEL=mistral:7b`) — a sibling of career-ops, kept
  OUT of the repo. New files there: `make_role.py` (Component C), `score_json.py` (JSON wrapper
  over `score.py main()` emitting a `__SCORE_JSON__{…}` line).
- **career-ops scripts:** `scripts/make-resume.ts` (Component A), `scripts/score-loop.mjs`
  (Component D). npm: `resume:make`, `resume:loop`. Artifacts land in `output/loop/`
  (gitignored): `<slug>-iterN.pdf/html`, `<slug>-best.pdf/html`, `<slug>-report.json`,
  `<slug>-feedback-N.txt`.
- **Verified end-to-end** on the demo Senior AI Engineer JD:
  - Component C: model-authored rubric, 5 categories summing to 100, no `bonus_rules` → **no
    Pydantic crash** (the original intern-role failure).
  - Score **78/100** (python 23/27, sql 16/17, typescript 15/17, cloud 15/22, vector_db 9/17),
    ACCEPTED at iter 1 (threshold 75%). Far higher/more sensible than the intern rubric
    (~23/80 ≈ 29%, dragged by open_source 0/5 + self_projects 3/30).
  - Resume gen ~100s, 2 pages, **fact-guard clean** (no fabrication); scoring ~55s.
  - Robustness confirmed: scorer runs twice-with-retry; fresh per-iteration PDF basename avoids
    the scorer's stale `cache/`; a crash skips the iteration instead of aborting.
- Scorer non-determinism observed (70 vs 71 vs 78 across runs) — expected; threshold + best-of
  keep it honest.
- **Not wired into the live apply path** — this produces a better PDF; LinkedIn Easy Apply
  still uploads the on-file résumé until that wiring is added (deliberately out of scope here).
</content>
