import type { JobSource, SourceKind } from '@career-ops/core';
import { adzunaSource } from './adzuna.ts';
import { ashbySource } from './ashby.ts';
import { greenhouseSource } from './greenhouse.ts';
import { hnSource } from './hn.ts';
import { joobleSource } from './jooble.ts';
import { jsearchSource } from './jsearch.ts';
import { leverSource } from './lever.ts';
import { remotiveSource } from './remotive.ts';
import { indeedSource, linkedinSource, ziprecruiterSource } from './boards/index.ts';
import { weworkremotelySource } from './weworkremotely.ts';

// Kinds without an adapter (e.g. workable, manual) return undefined and the source is skipped.
const ADAPTERS: Partial<Record<SourceKind, JobSource>> = {
  greenhouse: greenhouseSource,
  lever: leverSource,
  ashby: ashbySource,
  remotive: remotiveSource,
  weworkremotely: weworkremotelySource,
  hn_whoishiring: hnSource,
  jsearch: jsearchSource,
  adzuna: adzunaSource,
  jooble: joobleSource,
  linkedin: linkedinSource,
  indeed: indeedSource,
  ziprecruiter: ziprecruiterSource,
};

export function getSource(kind: string): JobSource | undefined {
  return ADAPTERS[kind as SourceKind];
}

export function implementedKinds(): string[] {
  return Object.keys(ADAPTERS);
}

/** API host each adapter talks to; used to back off per host (one block pauses every source on that host). */
const API_HOSTS: Record<string, string> = {
  greenhouse: 'boards-api.greenhouse.io',
  lever: 'api.lever.co',
  ashby: 'api.ashbyhq.com',
  remotive: 'remotive.com',
  weworkremotely: 'weworkremotely.com',
  hn_whoishiring: 'hn.algolia.com',
  jsearch: 'jsearch.p.rapidapi.com',
  adzuna: 'api.adzuna.com',
  jooble: 'jooble.org',
};

export function sourceApiHost(kind: string): string | undefined {
  return API_HOSTS[kind];
}

/** Aggregator boards re-list postings that ATS boards publish first-hand; the ATS copy is always the original. */
export const ATS_KINDS: readonly string[] = ['greenhouse', 'lever', 'ashby'];
export const AGGREGATOR_KINDS: readonly string[] = ['remotive', 'weworkremotely', 'hn_whoishiring', 'jsearch', 'adzuna', 'jooble', 'linkedin', 'indeed', 'ziprecruiter'];
/** Keyed search aggregators: rolling daily query windows, quota-limited, apply links resolved to the employer's ATS. */
export const ROLLING_AGGREGATOR_KINDS: readonly string[] = ['jsearch', 'adzuna', 'jooble'];

/** Logged-in browser boards: read-only browsing of the user's own accounts, guarded by boards/guard.ts. Not API hosts (no per-host backoff). */
export const BOARD_BROWSER_KINDS: readonly string[] = ['linkedin', 'indeed', 'ziprecruiter'];
