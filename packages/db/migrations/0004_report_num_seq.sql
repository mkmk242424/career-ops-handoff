-- Evaluation report numbers are handed out by this sequence (reserved safely under concurrency).
-- The worker setval()s it to max(existing reports/NNN-*.md, evaluations.report_num) at start of each evaluation.
CREATE SEQUENCE IF NOT EXISTS "report_num_seq" AS integer START WITH 1 MINVALUE 1;
