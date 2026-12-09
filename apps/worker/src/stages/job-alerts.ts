// Job alerts (tick, before discovery): Indeed / ZipRecruiter job-alert e-mails in the candidate's Gmail become leads.
// Both sites show a "verify you are human" check to the agent's browser, so the agent never browses them. Their alert
// e-mails list the same postings; each listing is looked up on the employer's own Greenhouse / Lever / Ashby board,
// and a board that has the job is added as a normal source, so discovery (next in the same run) scans it directly and
// brings in the full posting with its apply link. Listings at companies the agent already scans need nothing more.
// Mail is read-only (IMAP EXAMINE + BODY.PEEK); bodies are parsed in memory, never stored or logged.
import { and, eq, sql } from 'drizzle-orm';
import { BlockedError, type HttpClient } from '@career-ops/core';
import { emitEvent, schema, type Db } from '@career-ops/db';
import { alertSiteOf, createHttpClient, findOnEmployerBoard, normTitle, parseAlertEmail, slugCandidates, type AlertListing, type AlertSite } from '@career-ops/sources';
import { loadMailboxOpener, mimeTexts, type MailboxClient, type MailMessage } from '../browser/mail.ts';
import type { StageContext, TickStage } from '../stage.ts';

const SOURCE_ID = 'email_alerts:main';
const ACTOR = 'stage:discovery' as const;
const FIRST_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** A company whose boards were checked without a match is not checked again for this long. */
const MISS_TTL_MS = 14 * 24 * 60 * 60_000;
/** Employer-board lookups per run (each is up to 9 small API requests). */
const MAX_LOOKUPS = 25;
// Mailbox search (substring of From): no TLD, so .com and .ca alerts both match; alertSiteOf() then checks the sender exactly.
const SENDERS: Record<AlertSite, string> = { indeed: 'indeed.', ziprecruiter: 'ziprecruiter.' };

export interface JobAlertsDeps {
  open?: (() => Promise<MailboxClient>) | null;
  http?: HttpClient;
  now?: () => Date;
}

interface AlertsConfig {
  lastMailAt?: string;
  /** company (lowercase) -> ISO time of the last lookup that found no board. */
  misses?: Record<string, string>;
}

export function alertHtml(m: MailMessage): string {
  const parts = mimeTexts(m.source);
  return parts.find((p) => /<a\s[^>]*href/i.test(p)) ?? '';
}

export function createJobAlertsStage(deps: JobAlertsDeps = {}): TickStage {
  let http = deps.http;
  const clock = deps.now ?? (() => new Date());
  return {
    name: 'job-alerts',
    enabled: (s) => s.stages.discovery,
    async tick(ctx) {
      const counters = { alert_emails: 0, alert_listings: 0, alert_known: 0, alert_boards_added: 0, alert_unresolved: 0, alert_lookups: 0 };
      const open = deps.open === undefined ? loadMailboxOpener() : deps.open;
      if (!open) return { counters };
      const row = await ensureRow(ctx.db);
      if (!row.enabled) return { counters };
      const cfg = (row.config ?? {}) as AlertsConfig;
      const now = clock();
      const since = cfg.lastMailAt ? new Date(cfg.lastMailAt) : new Date(now.getTime() - FIRST_LOOKBACK_MS);

      // 1. read the alert e-mails received since the last run
      const listings: AlertListing[] = [];
      let newest = since;
      const box = await open();
      try {
        for (const site of Object.keys(SENDERS) as AlertSite[]) {
          for (const m of await box.fetchSince(since, SENDERS[site])) {
            if (m.date <= since || alertSiteOf(m.from) !== site) continue;
            counters.alert_emails++;
            if (m.date > newest) newest = m.date;
            listings.push(...parseAlertEmail(site, alertHtml(m)));
          }
        }
      } finally {
        await box.close();
      }
      counters.alert_listings = listings.length;

      // 2. look each new listing up on the employer's own board
      http ??= createHttpClient();
      const misses = { ...(cfg.misses ?? {}) };
      for (const [k, at] of Object.entries(misses)) if (now.getTime() - Date.parse(at) > MISS_TTL_MS) delete misses[k];
      const unresolved: string[] = [];
      const seen = new Set<string>();
      for (const l of listings) {
        if (ctx.signal.aborted) break;
        const company = l.company.toLowerCase();
        const key = `${company}|${normTitle(l.title)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if ((await knownJob(ctx.db, l)) || (await knownBoard(ctx.db, l.company))) {
          counters.alert_known++;
          continue;
        }
        if (misses[company] || counters.alert_lookups >= MAX_LOOKUPS) {
          counters.alert_unresolved++;
          unresolved.push(`${l.title} @ ${l.company}`);
          continue;
        }
        counters.alert_lookups++;
        let match = null;
        try {
          match = await findOnEmployerBoard(http, l.company, l.title);
        } catch (err) {
          if (err instanceof BlockedError) break; // a board API refused: stop for this run, never push on
          ctx.log('job-alerts: board lookup failed', { company: l.company, error: err instanceof Error ? err.message : String(err) });
        }
        if (!match) {
          misses[company] = now.toISOString();
          counters.alert_unresolved++;
          unresolved.push(`${l.title} @ ${l.company}`);
          continue;
        }
        const id = `${match.kind}:${match.slug}`;
        const [added] = await ctx.db
          .insert(schema.jobSources)
          .values({ id, kind: match.kind, name: l.company, config: { slug: match.slug, company: l.company, discoveredVia: 'email_alerts' }, enabled: true })
          .onConflictDoNothing()
          .returning({ id: schema.jobSources.id });
        if (added) {
          counters.alert_boards_added++;
          await emitEvent(ctx.db, {
            runId: ctx.runId,
            actor: ACTOR,
            action: 'SETTINGS_CHANGED',
            result: 'ok',
            summary: `${l.company}: "${l.title}" from a ${l.site === 'indeed' ? 'Indeed' : 'ZipRecruiter'} alert is on their ${match.kind} board; it will now be scanned directly`,
            evidence: { sourceId: id, discoveredVia: 'email_alerts', site: l.site, kind: match.kind, slug: match.slug },
            idempotencyKey: `board-discovered:${id}`,
          });
        }
      }

      // 3. remember where we got to
      const next: AlertsConfig = { ...cfg, lastMailAt: newest.toISOString(), misses };
      await ctx.db
        .update(schema.jobSources)
        .set({ config: next as Record<string, unknown>, lastRunAt: now, lastSuccessAt: now, lastError: null })
        .where(eq(schema.jobSources.id, SOURCE_ID));
      if (counters.alert_emails > 0) {
        await emitEvent(ctx.db, {
          runId: ctx.runId,
          actor: ACTOR,
          action: 'SOURCE_SCANNED',
          result: 'ok',
          summary: `Job alerts: ${counters.alert_emails} e-mail(s), ${counters.alert_listings} listing(s): ${counters.alert_known} already covered, ${counters.alert_boards_added} new employer board(s), ${counters.alert_unresolved} not on a board the agent can read`,
          evidence: { sourceId: SOURCE_ID, ...counters, total: 0, unresolved: unresolved.slice(0, 20) },
        });
      }
      return { counters };
    },
  };
}

async function ensureRow(db: Db) {
  await db
    .insert(schema.jobSources)
    .values({ id: SOURCE_ID, kind: 'email_alerts', name: 'Job alert e-mails (Indeed, ZipRecruiter)', config: {}, enabled: true })
    .onConflictDoNothing();
  const [row] = await db.select().from(schema.jobSources).where(eq(schema.jobSources.id, SOURCE_ID));
  return row!;
}

/** A job with this company and (normalised) title is already in the database, from any source. */
async function knownJob(db: Db, l: AlertListing): Promise<boolean> {
  const rows = await db
    .select({ title: schema.jobs.title })
    .from(schema.jobs)
    .where(sql`lower(${schema.jobs.company}) = ${l.company.toLowerCase()}`)
    .limit(500);
  const want = normTitle(l.title);
  return rows.some((r) => normTitle(r.title) === want);
}

/** The company's Greenhouse / Lever / Ashby board is already a source (it is scanned anyway). */
async function knownBoard(db: Db, company: string): Promise<boolean> {
  const slugs = slugCandidates(company);
  if (slugs.length === 0) return false;
  const [row] = await db
    .select({ id: schema.jobSources.id })
    .from(schema.jobSources)
    .where(
      and(
        sql`${schema.jobSources.kind} in ('greenhouse', 'lever', 'ashby')`,
        sql`(lower(${schema.jobSources.name}) = ${company.toLowerCase()} or lower(${schema.jobSources.config} ->> 'slug') in (${sql.join(slugs.map((s) => sql`${s}`), sql`, `)}))`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

export const jobAlertsStage = createJobAlertsStage();
