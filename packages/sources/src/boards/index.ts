import type { BoardPlatformSpec } from './platform.ts';
import type { BoardPlatform } from './guard.ts';
import { createBoardSource } from './board-source.ts';
import { linkedinPlatform } from './linkedin.ts';
import { indeedPlatform } from './indeed.ts';
import { ziprecruiterPlatform } from './ziprecruiter.ts';

export * from './guard.ts';
export * from './links.ts';
export * from './platform.ts';
export { createBoardSource, BOARD_TOS_NOTE, type BoardListing } from './board-source.ts';
export { launchBoardContext, launchBoardDriver, boardProfileDir, repoRoot } from './browser.ts';
export { linkedinPlatform, LINKEDIN_SELECTORS, parseLinkedInResults, parseLinkedInDetail, linkedinSearchUrl, linkedinJobId } from './linkedin.ts';
export { indeedPlatform, INDEED_SELECTORS, parseIndeedResults, parseIndeedDetail, indeedSearchUrl, indeedJobId } from './indeed.ts';
export { ziprecruiterPlatform, ZIPRECRUITER_SELECTORS, parseZipRecruiterResults, parseZipRecruiterDetail, ziprecruiterSearchUrl, zipJobId } from './ziprecruiter.ts';

export const BOARD_SPECS: Record<BoardPlatform, BoardPlatformSpec> = {
  linkedin: linkedinPlatform,
  indeed: indeedPlatform,
  ziprecruiter: ziprecruiterPlatform,
};

export const linkedinSource = createBoardSource(linkedinPlatform);
export const indeedSource = createBoardSource(indeedPlatform);
export const ziprecruiterSource = createBoardSource(ziprecruiterPlatform);
