# Graph Report - career-ops  (2026-11-18)

## Corpus Check
- 323 files · ~481,257 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 13 file(s) not represented in the graph (top: (none) 5, .woff2 4, .example 1)

## Summary
- 2942 nodes · 8924 edges · 102 communities (101 shown, 1 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 101 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- Apply test helpers
- LLM client and Ollama
- Dashboard UI and tracker
- Application fill helpers
- Fact guard and experience
- Job search sources
- Resume rendering
- Aggregator queries
- Answer and document tests
- Dashboard actions and transitions
- Claude CLI and sessions
- Submit and parked jobs
- Submit helpers
- Approval and guards
- Board apply engine
- Dashboard queries
- Web dependencies
- Phenom adapter
- Workday adapter
- Answers file
- LinkedIn Easy Apply
- Answer prompts
- Job and HTTP helpers
- Workday types and tests
- Documents pipeline
- Ashby adapter
- Needs-you inbox
- Discovery stage
- Apply-link resolution
- Resolve and standing
- Prepare and auto-approve
- Greenhouse adapter
- Application glance
- Database schema
- Aggregator common
- Job-alert emails
- Links CSV intake
- Eightfold adapter
- Worker dependencies
- Lever adapter
- guard
- gap interview
- mail sync
- apply
- page
- session
- apply queries
- mail
- evaluate tests
- rules
- workday
- platform
- evaluate
- normalize
- package
- ziprecruiter
- tsconfig
- apply url
- submit tests
- normalize
- status
- package
- inbox scan
- runner
- transition
- boards
- email apply
- workable
- credentials
- layout
- render
- guard
- application tests
- evaluate
- gem
- workday cv
- package
- evaluation
- greenhouse tests
- config
- package
- refilter
- board apply
- inboxMail
- workday
- match
- queue
- read page
- triage
- indeed apply
- board apply
- location
- run next
- package
- mail
- log
- board apply
- liveness
- status text
- links
- numbering

## God Nodes (most connected - your core abstractions)
1. `db()` - 106 edges
2. `schema` - 64 edges
3. `Db` - 62 edges
4. `emitEvent()` - 62 edges
5. `transitionApplication()` - 48 edges
6. `StageContext` - 43 edges
7. `createHumanTask()` - 43 edges
8. `transitionJob()` - 36 edges
9. `FormField` - 35 edges
10. `getSettings()` - 34 edges

## Surprising Connections (you probably didn't know these)
- `EvaluatePrompt` --inherits--> `PromptSpec`  [EXTRACTED]
  apps/worker/src/prompts/evaluate.ts → packages/llm/src/types.ts
- `buildCompUser()` --calls--> `untrusted()`  [EXTRACTED]
  apps/worker/src/prompts/evaluate.ts → packages/llm/src/types.ts
- `TriagePrompt` --inherits--> `PromptSpec`  [EXTRACTED]
  apps/worker/src/prompts/triage.ts → packages/llm/src/types.ts
- `resolveTaskByKey()` --calls--> `resolveHumanTask()`  [EXTRACTED]
  apps/worker/src/stages/submit.ts → packages/db/src/repos.ts
- `stopRun()` --calls--> `emitEvent()`  [EXTRACTED]
  apps/web/app/actions.ts → packages/db/src/events.ts

## Import Cycles
- None detected.

## Communities (102 total, 1 thin omitted)

### Community 0 - "Apply test helpers"
Cohesion: 0.06
Nodes (56): MailMessage, BETWEEN_ROUNDS, ORPHAN_STALE_MS, RunnerDeps, runRowStage(), DeferError, normalizeStage, addJsearch() (+48 more)

### Community 1 - "LLM client and Ollama"
Cohesion: 0.04
Nodes (62): DocumentServiceOptions, buildLlm(), LlmSetup, unavailableLlm, LlmCallError, mkCtx(), mkCtx(), Mock (+54 more)

### Community 2 - "Dashboard UI and tracker"
Cohesion: 0.07
Nodes (69): ApplicationPage(), AUTO_SOURCES, autoLabel(), dynamic, Field, MATCH_TONE, MatchReport, pkgFields() (+61 more)

### Community 3 - "Application fill helpers"
Cohesion: 0.08
Nodes (64): BrowserSessions, bindWorkday(), deferWorkdayProblem(), KEYS(), resolveWorkdayTasks(), WorkdayBinding, autoAnswerField(), autoResolveRows() (+56 more)

### Community 4 - "Fact guard and experience"
Cohesion: 0.05
Nodes (71): absMonth(), answerExperienceQuestion(), claimedYears(), claimSubject(), CvExperience, CvExperienceRole, DOMAINS, escapeRe() (+63 more)

### Community 5 - "Job search sources"
Cohesion: 0.05
Nodes (64): ADZUNA_TOS_NOTE, AdzunaJob, adzunaRequestUrl(), adzunaSource, AshbyJob, ashbySource, yearlySalary(), BOARD_TOS_NOTE (+56 more)

### Community 6 - "Resume rendering"
Cohesion: 0.07
Nodes (60): check(), CoverFailure, CoverLetterResult, generateCoverLetter(), aliasesOf(), canonSkill(), cvBodyText(), MAX_PAGES (+52 more)

### Community 7 - "Aggregator queries"
Cohesion: 0.11
Nodes (42): CanonicalJob, ProvenanceEntry, RawJob, RawJobRef, SourceContext, inferCountry(), inferRemotePolicy(), inferSeniority() (+34 more)

### Community 8 - "Answer and document tests"
Cohesion: 0.06
Nodes (30): DecidedFieldAnswer, DocumentService, DraftedAnswer, FactGuardFinding, FactGuardReport, DetailedDocumentService, DISCOVERY_SHARE, HARD_RESERVE_CALLS (+22 more)

### Community 9 - "Dashboard actions and transitions"
Cohesion: 0.09
Nodes (42): evaluateAnyway(), LabelInput, overrideRejection(), requestRun(), resolveTask(), runDiscovery(), runFull(), saveLabel() (+34 more)

### Community 10 - "Claude CLI and sessions"
Cohesion: 0.07
Nodes (36): dynamic, GET(), allowedHosts(), consumeLoginCode(), dashboardToken(), GuardInput, guardRequest(), isAllowedHost() (+28 more)

### Community 11 - "Submit and parked jobs"
Cohesion: 0.07
Nodes (39): bindBoardBudget(), createDbBoardStore(), ACTOR, configured, countAttempts(), createSubmitStage(), DEFAULT_ADAPTERS, IntentResult (+31 more)

### Community 12 - "Submit helpers"
Cohesion: 0.08
Nodes (34): buildReviewPackage(), isFileRow(), norm(), readBackMatches(), ACTOR, FinishDeps, finishInBrowser(), FinishOutcome (+26 more)

### Community 13 - "Approval and guards"
Cohesion: 0.07
Nodes (31): dynamic, GET(), dynamic, GET(), ApproveCheck, APPROVER, buildApprovalClaims(), mintFor() (+23 more)

### Community 14 - "Board apply engine"
Cohesion: 0.08
Nodes (42): advance(), atReview(), BoardStoreState, buttons(), chain, checkChallenge(), resolveReview(), DEFAULT_APPLY_PER_DAY (+34 more)

### Community 15 - "Dashboard queries"
Cohesion: 0.08
Nodes (40): dynamic, GET(), runtime, databaseUrl(), db(), g, newListenClient(), ACTION_GROUPS (+32 more)

### Community 16 - "Web dependencies"
Cohesion: 0.06
Nodes (44): dependencies, @career-ops/core@*, @career-ops/db@*, clsx@^2.1.1, drizzle-orm@^0.44.7, lucide-react@^1.52.0, next@^16.4.6, pg@^8.23.1 (+36 more)

### Community 17 - "Phenom adapter"
Cohesion: 0.10
Nodes (39): advance(), alerts, atFinal(), byId(), checkBlocked(), ctl(), dismissCookies(), fieldId() (+31 more)

### Community 18 - "Workday adapter"
Cohesion: 0.09
Nodes (40): AuthResult, closePopup(), parseStructuredId(), datePieces(), digits(), ensureEntries(), enumerateOptions(), fillOne() (+32 more)

### Community 19 - "Answers file"
Cohesion: 0.09
Nodes (36): AutoEnv, AnswerContext, AnswerDecision, answerFromFile(), AnswersFile, bandOf(), currentEmployerFromCv(), cvSpokenLanguages() (+28 more)

### Community 20 - "LinkedIn Easy Apply"
Cohesion: 0.09
Nodes (30): BoardRuntime, boardRuntime(), defaults(), memoryBoardStore, resetBoardApply(), LINKEDIN_APPLY_HOSTS, LINKEDIN_APPLY_SELECTORS, linkedinEasyApplyAdapter (+22 more)

### Community 21 - "Answer prompts"
Cohesion: 0.11
Nodes (30): check(), draftAnswer(), NotAnOpenQuestionError, profileNotes(), sanitizeCitations(), conservative(), decideAnswer(), EXPERIENCE_Q (+22 more)

### Community 22 - "Job and HTTP helpers"
Cohesion: 0.06
Nodes (27): network(), network(), RFC-9309, BlockedError, DISCOVERY_STRATEGIES, DiscoveryStrategy, EMPLOYMENT_TYPES, HttpRequestOptions (+19 more)

### Community 23 - "Workday types and tests"
Cohesion: 0.08
Nodes (25): defaults(), resetWorkday(), CredentialStore, generatePassword(), isWorkdayUrl(), MailReader, passwordMeetsRules(), requisitionOf() (+17 more)

### Community 24 - "Documents pipeline"
Cohesion: 0.13
Nodes (33): PreparedDocuments, TailorFallback, ACTOR, createDocumentService(), decideAnswer(), draftAnswer(), prepareDocuments(), uniqueRel() (+25 more)

### Community 25 - "Ashby adapter"
Cohesion: 0.09
Nodes (27): ASHBY_APPLY_HOSTS, ashbyApplyUrl(), AshbyEntry, AshbyFieldDef, ashbyForm(), AshbyPosting, AshbySection, fillSchool() (+19 more)

### Community 26 - "Needs-you inbox"
Cohesion: 0.14
Nodes (27): answerGapInterview(), GapSkill, openTask(), sendNow(), submitSecurityCode(), ActionForm(), SubmitButton(), AnswerFieldProps (+19 more)

### Community 27 - "Discovery stage"
Cohesion: 0.09
Nodes (29): blockBackoffMs(), bumpListedAndReopen(), CONTENT_STATUSES, createDiscoveryStage(), DATA_DERIVED_REJECTIONS, DIRECT_BOARD_KINDS, discoverBoard(), errorBackoffMs() (+21 more)

### Community 28 - "Apply-link resolution"
Cohesion: 0.12
Nodes (29): DiscoveryOptions, HttpClient, AggregatorPayload, ApplyType, AtsKind, BOARD_HOSTS, COMPANY_GREENHOUSE, detectAtsFromUrl() (+21 more)

### Community 29 - "Resolve and standing"
Cohesion: 0.14
Nodes (29): FIX, InboxGroup, standingKeyFor(), base(), canonicalKeys(), COUNTRIES, countriesIn(), human() (+21 more)

### Community 30 - "Prepare and auto-approve"
Cohesion: 0.12
Nodes (28): resendApplication(), ACTOR, RETRYABLE, retryFailed(), RowStage, ApplicationPlannerFilter, createApplicationPlannerStage(), IN_PROGRESS (+20 more)

### Community 31 - "Greenhouse adapter"
Cohesion: 0.09
Nodes (26): fillLocation(), applicationForm(), Block, byId(), enterSecurityCode(), fillCombobox(), FillContext, formAnchorId() (+18 more)

### Community 32 - "Application glance"
Cohesion: 0.15
Nodes (28): ApplicationGlance(), BAR, REMOTE_LABEL, RING, Stat(), ANSWER_GROUP_ORDER, AnswerGroup, answerGroupOf() (+20 more)

### Community 33 - "Database schema"
Cohesion: 0.08
Nodes (28): EventInput, deepMerge(), DeepPartial, isPlainObject(), NewHumanTask, agentEvents, agentRuns, applicationFields (+20 more)

### Community 34 - "Aggregator common"
Cohesion: 0.10
Nodes (24): AGGREGATOR_ENV, budgetOf(), dayKey(), EmploymentType, EnvLike, monthKey(), QuotaCounter, QuotaLimits (+16 more)

### Community 35 - "Job-alert emails"
Cohesion: 0.11
Nodes (25): ACTOR, AlertsConfig, createJobAlertsStage(), jobAlertsStage, knownBoard(), knownJob(), SENDERS, ALERT_SENDERS (+17 more)

### Community 36 - "Links CSV intake"
Cohesion: 0.15
Nodes (25): ClassifiedLink, classifyLink(), googleJobId(), hostOf(), LinkKind, linkKind(), cell(), formatStatusCsv() (+17 more)

### Community 37 - "Eightfold adapter"
Cohesion: 0.11
Nodes (24): pickOptionByText(), chooseFromCombo(), comboControl(), css(), EfChoice, EfQuestion, EfQuestions, eightfoldAdapter (+16 more)

### Community 38 - "Worker dependencies"
Cohesion: 0.10
Nodes (26): dependencies, @career-ops/apply@*, @career-ops/core@*, @career-ops/db@*, @career-ops/llm@*, @career-ops/sources@*, drizzle-orm@^0.44.0, imapflow@^2.2.10 (+18 more)

### Community 39 - "Lever adapter"
Cohesion: 0.10
Nodes (20): Block, byName(), clean(), Ctl, decodeEntities(), ENTITIES, hasClass(), LEVER_APPLY_HOSTS (+12 more)

### Community 40 - "guard"
Cohesion: 0.09
Nodes (20): BOARD_PLATFORMS, BoardDriver, BoardLimits, CAPTCHA_SIGNATURES, CHALLENGE_PHRASES, ChallengeKind, DEFAULT_LIMITS, detectChallenge() (+12 more)

### Community 41 - "gap interview"
Cohesion: 0.14
Nodes (21): buildGapEvidencePrompt(), buildGapEvidenceUser(), GAP_EVIDENCE_PROMPT_ID, GAP_EVIDENCE_PROMPT_VERSION, GapEvidence, aggregateGaps(), checkedAgainstCv, fillFromCv() (+13 more)

### Community 42 - "mail sync"
Cohesion: 0.11
Nodes (21): TickStage, ACTOR, clean(), confirmationEmailSince(), isConfirmationHeader(), isVerificationHeader(), MailClass, mailHeadersSince() (+13 more)

### Community 43 - "apply"
Cohesion: 0.10
Nodes (20): FillInputs, Classification, out(), wordCount(), arg(), loadStandingAnswers(), main(), matches() (+12 more)

### Community 44 - "page"
Cohesion: 0.14
Nodes (23): dynamic, FieldItem(), GenericItem(), GROUPS, InboxPage(), Links(), safeHref(), SPECIAL (+15 more)

### Community 45 - "session"
Cohesion: 0.12
Nodes (18): main(), SIGN_IN, BOARD_KEYS, BrowserSessionOptions, createBrowserSessions(), run(), getBrowserSessions(), PageSession (+10 more)

### Community 46 - "apply queries"
Cohesion: 0.12
Nodes (20): dynamic, metadata, RootLayout(), ControlBar(), counters(), ITEMS, Nav(), applicationDetail() (+12 more)

### Community 47 - "mail"
Cohesion: 0.13
Nodes (16): createMailReader(), decodeEntities(), decodePart(), decodeQuotedPrintable(), extractUrls(), GmailOptions, loadMailReader(), MailHeader (+8 more)

### Community 48 - "evaluate tests"
Cohesion: 0.09
Nodes (16): applicationTickStages, finalStages, LLM_STAGE_NAMES, rowStages, tickStages, APPLICATION_LLM_STAGE_NAMES, applicationRowStages, applicationTickStages (+8 more)

### Community 49 - "rules"
Cohesion: 0.14
Nodes (21): primaryInProgress(), inferCountries(), applyRules(), fallbackCountriesOf(), isFallbackJob(), jobAgeDays(), Markets, openToCanada() (+13 more)

### Community 50 - "workday"
Cohesion: 0.17
Nodes (21): bodyText(), clickAuthButton(), createAccount(), dismissCookies(), fillAuthField(), firstVisible(), followVerification(), openApplication() (+13 more)

### Community 51 - "platform"
Cohesion: 0.25
Nodes (20): indeedHost(), indeedSearchUrl(), parseIndeedDetail(), parseIndeedResults(), parseLinkedInDetail(), parseLinkedInResults(), decodeIndeedApply, decodeLinkedInApply (+12 more)

### Community 52 - "evaluate"
Cohesion: 0.17
Nodes (22): buildTriageUser(), reserveForApplications(), ACTOR, appendStories(), compensationScore(), coverageScore(), EVALUATE_LITE_ID, fallbackCallsToday() (+14 more)

### Community 53 - "normalize"
Cohesion: 0.15
Nodes (20): llmBudgetDeferral(), LINK_SOURCE_ID, ACTOR, BOARD_LABEL, Extracted, extractNames(), demoteAggregator(), earlier() (+12 more)

### Community 54 - "package"
Cohesion: 0.11
Nodes (20): dependencies, @career-ops/core@*, drizzle-orm@^0.44.0, pg@^8.16.0, devDependencies, drizzle-kit@^0.31.0, @electric-sql/pglite@^0.3.0, @types/pg@^8.15.0 (+12 more)

### Community 55 - "ziprecruiter"
Cohesion: 0.14
Nodes (17): BoardListing, boardProfileDir(), launchBoardContext(), launchBoardDriver(), BoardPlatform, INDEED_SELECTORS, indeedPlatform, BOARD_SPECS (+9 more)

### Community 56 - "tsconfig"
Cohesion: 0.09
Nodes (21): compilerOptions, allowImportingTsExtensions, allowJs, esModuleInterop, incremental, isolatedModules, jsx, lib (+13 more)

### Community 57 - "apply url"
Cohesion: 0.16
Nodes (20): Args, headlineFor(), main(), parseArgs(), rootDir, SetupError, StateSummaryInput, STATUS_REASON (+12 more)

### Community 58 - "submit tests"
Cohesion: 0.13
Nodes (17): APPROVAL_TTL_MS, parkedEntry(), blocked(), fixture(), getApp(), REPO, run(), SECRET (+9 more)

### Community 59 - "normalize"
Cohesion: 0.15
Nodes (19): ALWAYS_STRIP_PARAMS, CA_PROVINCES, canonicalizeUrl(), CITIES, COUNTRY_CODES, countryOfLocation(), descHash(), fingerprint() (+11 more)

### Community 60 - "status"
Cohesion: 0.10
Nodes (18): RefilterResult, ACTIVE, createExpireStage(), expireStage, APPLICATION_FAILURE_STATUSES, APPLICATION_FORWARD, APPLICATION_NO_FAIL, APPLICATION_STATUSES (+10 more)

### Community 61 - "package"
Cohesion: 0.13
Nodes (20): dependencies, @career-ops/core@*, @career-ops/db@*, @career-ops/sources@*, drizzle-orm@^0.44.0, playwright@*, yaml@^2.8.0, zod@^4.1.0 (+12 more)

### Community 62 - "inbox scan"
Cohesion: 0.15
Nodes (17): loadMailboxOpener(), mimeTexts(), ACTOR, INBOX_SCAN_EVERY_MS, inboxScanLoop(), InboxScanResult, LABEL, loadIgnored() (+9 more)

### Community 63 - "runner"
Cohesion: 0.19
Nodes (18): createLogger(), main(), parseArgs(), rootDir, claimRequestedRun(), drainInternal(), drainRowStages(), effectiveSettings() (+10 more)

### Community 64 - "transition"
Cohesion: 0.14
Nodes (18): EnqueueLinkOptions, DuplicateVerdict, Actor, EVENT_ACTIONS, EVENT_RESULTS, EventAction, EventResult, ReasonCode (+10 more)

### Community 65 - "boards"
Cohesion: 0.10
Nodes (19): CH_CLOUDFLARE, CH_HCAPTCHA, CH_LINKEDIN_CHECKPOINT, CH_LOGIN_FORM, CH_RECAPTCHA, CH_RECAPTCHA_BFRAME, CH_UNUSUAL, INDEED_DETAIL_APPLY (+11 more)

### Community 66 - "email apply"
Cohesion: 0.15
Nodes (15): configureEmailApply(), deobfuscate(), emailAdapter, emailBody(), EmailRuntime, FIELDS, findApplyEmail(), loadGmailSender() (+7 more)

### Community 67 - "workable"
Cohesion: 0.14
Nodes (12): choicesOf(), mapField(), mapWorkableForm(), parseWorkableRef(), WkChoice, WkField, WkSection, WORKABLE_APPLY_HOSTS (+4 more)

### Community 68 - "credentials"
Cohesion: 0.17
Nodes (13): askHidden(), main(), createCredentialStore(), CredentialKeyError, credentialsPath(), deriveKey(), INFO, loadCredentialStore() (+5 more)

### Community 69 - "layout"
Cohesion: 0.17
Nodes (15): AnalyzeOptions, analyzeReference(), AnalyzeResult, imagesToBase64(), MIME, BULLET_GLYPH, Hex, LayoutSpec (+7 more)

### Community 70 - "render"
Cohesion: 0.19
Nodes (15): cell(), DIM_LABEL, fmtScore(), renderReport(), ReportInput, ReportJob, reportNumStr(), reportRelPath() (+7 more)

### Community 71 - "guard"
Cohesion: 0.22
Nodes (5): scanBoardSource(), structured(), BoardGuard, createGuardedLoader(), localClock()

### Community 72 - "application tests"
Cohesion: 0.14
Nodes (9): extractForm(), fakeAdapter(), fakeBrowser(), fakeForm(), FillMode, FX, pipeline(), run() (+1 more)

### Community 73 - "evaluate"
Cohesion: 0.14
Nodes (14): buildCompUser(), buildEvaluatePrompt(), buildEvaluateUser(), buildJobBody(), COMP_PROMPT_ID, COMP_PROMPT_VERSION, CompResearch, EvalCandidateContext (+6 more)

### Community 74 - "gem"
Cohesion: 0.17
Nodes (14): GEM_APPLY_HOSTS, gemAdapter, gemConfirmation(), GemField, GemForm, gemForm(), GemQuestion, mapGemForm() (+6 more)

### Community 75 - "workday cv"
Cohesion: 0.21
Nodes (16): bold(), CvEducation, CvJob, cvStructuredValue(), entries(), monthOf(), MONTHS, my() (+8 more)

### Community 76 - "package"
Cohesion: 0.15
Nodes (16): dependencies, @career-ops/core@*, @career-ops/db@*, drizzle-orm@^0.44.0, node-html-parser@^9.0.4, zod@^4.1.0, exports, @career-ops/core (+8 more)

### Community 77 - "evaluation"
Cohesion: 0.16
Nodes (12): computeGlobalScore(), DimensionScore, EvidenceQuote, normalizeForQuote(), QuoteCorpus, RequirementMatch, SCORE_DIMENSIONS, StarStory (+4 more)

### Community 78 - "greenhouse tests"
Cohesion: 0.17
Nodes (9): linkedinJobId(), greenhouseSource, splitLocations(), attachLinkedInRef(), LINKEDIN_HOLD_MS, linkedinIdFromCandidates(), ApplyCandidate, config (+1 more)

### Community 79 - "config"
Cohesion: 0.17
Nodes (14): AtsInfo, AtsKind, detectAts(), detectOne(), firstSegment(), loadPortals(), parsePortals(), Portals (+6 more)

### Community 80 - "package"
Cohesion: 0.16
Nodes (15): dependencies, @anthropic-ai/sdk@*, @career-ops/core@*, @career-ops/db@*, zod@^4.1.0, exports, ./testing, @career-ops/core (+7 more)

### Community 81 - "refilter"
Cohesion: 0.19
Nodes (11): ACTOR, CANCELLABLE_APPS, main(), QUEUED, refilterQueue(), SETTLED_APPS, dealBreakersFromProfile(), createDb() (+3 more)

### Community 82 - "board apply"
Cohesion: 0.18
Nodes (10): BoardExternalApplyError, BoardValidationError, BoardWizardError, externalApplyTarget(), isExternalApplyUrl(), visibleOrNull(), withBoardPage(), applyButton() (+2 more)

### Community 83 - "inboxMail"
Cohesion: 0.24
Nodes (12): classifyInboxMail(), companyKey(), decode(), extractCompany(), INBOX_CATEGORIES, InboxBucket, inboxBucket(), InboxHeader (+4 more)

### Community 84 - "workday"
Cohesion: 0.21
Nodes (13): advance(), advanceButtons(), atReview(), challengeOf(), checkChallenge(), inspectWalk(), navButtons(), norml() (+5 more)

### Community 85 - "match"
Cohesion: 0.21
Nodes (12): TailoredResume, buildMatchPrompt(), GOOD_ENOUGH, GradedResume, gradeResume(), MATCH_PROMPT_ID, MATCH_PROMPT_VERSION, MatchGrade (+4 more)

### Community 86 - "queue"
Cohesion: 0.18
Nodes (12): NON_RECLAIMABLE_APPLICATION_STATUSES, claimApplications(), ClaimOptions, claimRows(), DEFAULT_CLAIM_MAX_ATTEMPTS, FailOptions, FailResult, QueueTable (+4 more)

### Community 87 - "read page"
Cohesion: 0.30
Nodes (10): DESCRIPTION_SELECTORS, detailFor(), directDetail(), externalApplyTarget(), googleApplyLinks(), isExternal(), LinkPage, LinkRead (+2 more)

### Community 88 - "triage"
Cohesion: 0.20
Nodes (11): buildTriagePrompt(), DEFAULT_EVAL_FROM, MODEL_DIMENSIONS, readIfExists(), stableStringify(), TRIAGE_PROMPT_ID, TRIAGE_PROMPT_VERSION, TriageEvaluation (+3 more)

### Community 89 - "indeed apply"
Cohesion: 0.17
Nodes (6): BoardApplySpec, Scope, INDEED_APPLY_HOSTS, INDEED_APPLY_SELECTORS, indeedApplyAdapter, indeedSpec

### Community 90 - "board apply"
Cohesion: 0.24
Nodes (4): BoardBudget, BoardBudgetError, readApplyCount(), readApplyPerDay()

### Community 91 - "location"
Cohesion: 0.42
Nodes (9): canonLocation(), clean(), COUNTRIES, locationParts(), matchLocationOption(), placeOption(), regionOption(), REGIONS (+1 more)

### Community 92 - "run next"
Cohesion: 0.20
Nodes (7): child, cwd, here, nextBin, require, esc(), notifyDesktop()

### Community 93 - "package"
Cohesion: 0.22
Nodes (10): dependencies, yaml@^2.8.0, zod@^4.1.0, exports, yaml, zod, name, private (+2 more)

### Community 94 - "mail"
Cohesion: 0.22
Nodes (4): MailboxClient, InboxScanDeps, JobAlertsDeps, MailSyncDeps

### Community 95 - "log"
Cohesion: 0.22
Nodes (3): Logger, LoggerOptions, LogLevel

### Community 96 - "board apply"
Cohesion: 0.29
Nodes (4): Summary, BoardChallengeError, BoardStore, Challenge

### Community 97 - "liveness"
Cohesion: 0.25
Nodes (7): APPLY_PATTERNS, classifyLiveness(), EXPIRED_PATTERNS, EXPIRED_URL_PATTERNS, LivenessInput, LivenessResult, MIN_CONTENT_CHARS

### Community 98 - "status text"
Cohesion: 0.33
Nodes (5): IN_PROGRESS, LinkState, OUTCOME_TEXT, RETRYABLE_APP, RETRYABLE_JOB

### Community 99 - "links"
Cohesion: 0.47
Nodes (5): asExternal(), decodeApplyHref(), decodeZipRecruiterApply, PARAMS, tryDecode()

### Community 100 - "numbering"
Cohesion: 0.83
Nodes (3): maxReportNumOnDisk(), reserveReportNum(), rowsOf()

## Knowledge Gaps
- **2 isolated node(s):** `RFC-822`, `RFC-9309`
  These have ≤1 connection - possible missing edges. (Counts symbols only; 919 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **1 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `db()` connect `Dashboard queries` to `Apply test helpers`, `LLM client and Ollama`, `Dashboard UI and tracker`, `submit tests`, `Answer and document tests`, `Dashboard actions and transitions`, `page`, `Approval and guards`, `apply queries`, `Submit helpers`, `evaluate tests`, `refilter`, `Needs-you inbox`?**
  _High betweenness centrality (0.031) - this node is a cross-community bridge._
- **Are the 33 inferred relationships involving `db()` (e.g. with `worker/test/aggregators.test.ts` and `addJsearch()`) actually correct?**
  _`db()` has 33 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-822`, `RFC-9309` to the rest of the system?**
  _2 weakly-connected nodes found - possible missing edges._
- **Should `Apply test helpers` be split into smaller, more focused modules?**
  _Cohesion score 0.05901389682086427 - nodes in this community are weakly interconnected._
- **Why does `emitEvent()` connect `Prepare and auto-approve` to `Apply test helpers`, `LLM client and Ollama`, `Application fill helpers`, `Dashboard actions and transitions`, `Submit and parked jobs`, `Submit helpers`, `Dashboard queries`, `Documents pipeline`, `Discovery stage`, `Database schema`, `Job-alert emails`, `Links CSV intake`, `mail sync`, `evaluate`, `normalize`, `inbox scan`, `runner`, `transition`, `guard`?**
  _High betweenness centrality (0.020) - this node is a cross-community bridge._
- **Should `LLM client and Ollama` be split into smaller, more focused modules?**
  _Cohesion score 0.042735042735042736 - nodes in this community are weakly interconnected._
- **Why does `getSettings()` connect `page` to `Apply test helpers`, `LLM client and Ollama`, `Dashboard UI and tracker`, `Database schema`, `Job search sources`, `Dashboard actions and transitions`, `Submit and parked jobs`, `apply queries`, `refilter`, `apply url`, `Prepare and auto-approve`, `runner`?**
  _High betweenness centrality (0.019) - this node is a cross-community bridge._