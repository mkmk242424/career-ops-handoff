import {
  inferCountry,
  inferRemotePolicy,
  inferSeniority,
  type CanonicalJob,
  type JobSource,
  type ProvenanceEntry,
  type RawJob,
  type RawJobRef,
  type SourceContext,
} from '@career-ops/core';
import { dedupe, employmentFromText, toIso, workplaceFromText } from '../common.ts';
import { htmlToText } from '../greenhouse.ts';
import { dayNumber, readPlannedQueries } from '../queries.ts';
import { applyResolution, fetchAggregatorPayload, unwrapPayload, type ApplyCandidate } from '../resolve-apply.ts';
import { launchBoardDriver } from './browser.ts';
import { BoardGuard, ChallengeStop, PLATFORM_LABEL, createGuardedLoader, type BoardDriver, type BoardPlatform, type GuardedLoaderOptions } from './guard.ts';
import { parseRelativeDate } from './links.ts';
import type { BoardPlatformSpec, JobDetail, ResultCard } from './platform.ts';

/**
 * Generic read-only board source. The JobSource contract fits a browser session well enough: discover() opens ONE
 * browser session (one tab, one platform), runs a few searches, visits detail pages of jobs we do not hold yet and
 * yields complete inline payloads; fetch() only resolves the apply link over plain HTTP; extract() is pure.
 *
 * Contract with the discovery stage (apps/worker/src/stages/discovery.ts), all injected into `ctx.config`:
 *   __guard      BoardGuard (caps + hours + challenge state); the stage persists guard.toState() and handles guard.challenge
 *   __knownIds   Set<string> of source_job_ids already stored (those never cost a detail view)
 * Test hooks: __openDriver, __loader (GuardedLoaderOptions).
 * A challenge does NOT throw out of discover(): jobs gathered so far are still returned and guard.challenge is set.
 */

export interface BoardListing {
  platform: BoardPlatform;
  id: string;
  url: string;
  card: ResultCard;
  detail: JobDetail;
}

export const BOARD_TOS_NOTE = 'Browses your own logged-in account, read-only, within a daily cap (see config.limits). Never clicks Apply/Save/Follow.';

export function createBoardSource(spec: BoardPlatformSpec): JobSource {
  const kind = spec.kind;

  return {
    kind,
    strategy: 'browser',

    async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
      if (ctx.config.session_ok !== true) return; // not connected: quiet no-op
      const guard = (ctx.config.__guard as BoardGuard | undefined) ?? new BoardGuard(kind, ctx.config, ctx.now);
      if (guard.blockReason()) return;
      const all = readPlannedQueries(ctx.config);
      if (all.length === 0) return;
      guard.recordSession();

      const known = ctx.config.__knownIds instanceof Set ? (ctx.config.__knownIds as Set<string>) : new Set<string>();
      const open = (ctx.config.__openDriver as (() => Promise<BoardDriver>) | undefined) ?? (() => launchBoardDriver(kind));
      const driver = await open();
      const load = createGuardedLoader(driver, guard, ctx.config.__loader as GuardedLoaderOptions | undefined);

      // Rotating window over the planned queries: consecutive sessions (also within one day) cover different queries.
      const per = guard.limits.searchesPerSession;
      const n = all.length;
      const sessionIdx = dayNumber(ctx.now()) * guard.limits.maxSessionsPerDay + Math.max(0, guard.state.sessions - 1);
      const queries = Array.from({ length: Math.min(per, n) }, (_, i) => all[(sessionIdx * per + i) % n]!);

      const seen = new Set<string>();
      try {
        for (const q of queries) {
          if (ctx.signal.aborted || !guard.canView()) break;
          const page = await load(spec.searchUrl(q));
          const cards = spec.parseResults(page.html, page.url);
          for (const card of cards) {
            if (ctx.signal.aborted) break;
            if (known.has(card.id) || seen.has(card.id)) continue;
            seen.add(card.id);
            if (!guard.canView()) break;
            guard.recordView();
            const dp = await load(card.url);
            const detail = spec.parseDetail(dp.html, dp.url);
            if (!(detail.title ?? card.title) || !(detail.company ?? card.company)) continue; // nothing usable (selector drift)
            const listing: BoardListing = { platform: kind, id: card.id, url: card.url, card, detail };
            yield { sourceJobId: card.id, url: card.url, inline: listing };
          }
        }
        // LinkedIn ids found via aggregators (provenance.linkedin; injected by the stage): served after the search
        // results, newest first. The same guard caps apply, so they never cost views beyond the daily budget.
        const pending = Array.isArray(ctx.config.__pendingIds) ? (ctx.config.__pendingIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
        for (const id of pending) {
          if (ctx.signal.aborted || !guard.canView()) break;
          if (known.has(id) || seen.has(id) || !/^\d+$/.test(id)) continue;
          seen.add(id);
          guard.recordView();
          const url = `https://www.linkedin.com/jobs/view/${id}/`;
          const dp = await load(url);
          const detail = spec.parseDetail(dp.html, dp.url);
          if (!detail.title || !detail.company) continue; // closed posting / selector drift
          const listing: BoardListing = { platform: kind, id, url, card: { id, url }, detail };
          yield { sourceJobId: id, url, inline: listing };
        }
      } catch (err) {
        if (!(err instanceof ChallengeStop)) {
          await driver.close();
          throw err;
        }
        // challenge: stop immediately, leave the window as is (the stage pauses the platform and asks the human).
      } finally {
        if (!guard.challenge) await driver.close();
      }
    },

    async fetch(ref: RawJobRef, ctx: SourceContext): Promise<RawJob> {
      const l = ref.inline as BoardListing;
      const cands: ApplyCandidate[] = l.detail.apply.type === 'external' && l.detail.apply.href ? [{ url: l.detail.apply.href, publisher: 'Company site', isDirect: true }] : [];
      return fetchAggregatorPayload(ref, ctx, cands);
    },

    extract(raw: RawJob, ctx): CanonicalJob {
      const { listing: l, resolved } = unwrapPayload<BoardListing>(raw.payload);
      const d = l.detail;
      const at = ctx.now().toISOString();
      const source = `${kind}:main`;
      const html = (path: string): ProvenanceEntry => ({ source, method: 'html_parse', path, at });
      const derived = (path: string, value?: unknown): ProvenanceEntry => ({ source: 'derived', method: 'derived', path, at, ...(value !== undefined ? { value } : {}) });

      const title = (d.title ?? l.card.title ?? '').trim();
      const company = (d.company ?? l.card.company ?? '').trim();
      const locations = dedupe([d.location ?? l.card.location ?? '']);
      const country = inferCountry(locations);
      const descriptionText = d.descriptionHtml ? htmlToText(d.descriptionHtml) : (d.descriptionText ?? '').trim();
      const postedAt = toIso(d.postedAt) ?? parseRelativeDate(d.postedText, ctx.now());
      const wp = workplaceFromText(d.workplaceText);
      const remote = wp ?? inferRemotePolicy([...locations, title]);

      const provenance: Record<string, ProvenanceEntry> = {
        sourceJobId: html('job id in URL'),
        title: html('detail title'),
        company: html('detail company'),
        url: html('job URL'),
        locations: html('detail location'),
        remotePolicy: wp ? html('workplace badge') : derived('locations+title'),
        seniority: derived('title'),
        listedVia: { source, method: 'derived', path: `${PLATFORM_LABEL[kind]} (logged-in browsing)`, at },
      };
      if (descriptionText) provenance.descriptionText = html('job description');
      if (postedAt) provenance.postedAt = html('posted date');

      const job: CanonicalJob = {
        sourceKind: kind,
        sourceJobId: l.id,
        company,
        title,
        descriptionText,
        url: l.url,
        applicationUrl: l.url,
        locations,
        country,
        remotePolicy: remote,
        employmentType: employmentFromText(d.employmentText),
        seniority: inferSeniority(title),
        technologies: [],
        postedAt,
        discoveryMethod: 'browser',
        provenance,
      };

      if (resolved) return applyResolution(job, resolved, source, at);

      // Not resolved (Easy Apply, an undecodable redirect, or the per-scan resolve budget ran out).
      const href = d.apply.type === 'external' ? d.apply.href : undefined;
      if (href) job.applicationUrl = href;
      const applyType = d.apply.type === 'easy' ? 'board_easy_apply' : 'external_unknown';
      job.provenance.applyType = derived('board apply button', { applyType, label: d.apply.label ?? null, publisher: PLATFORM_LABEL[kind] });
      return job;
    },

    async healthCheck(ctx: SourceContext) {
      if (ctx.config.session_ok !== true) return { ok: true, detail: `not connected - run npm run connect -- ${kind}` };
      return { ok: true, detail: `connected${typeof ctx.config.session_at === 'string' ? ` (${ctx.config.session_at})` : ''}` };
    },
  };
}
