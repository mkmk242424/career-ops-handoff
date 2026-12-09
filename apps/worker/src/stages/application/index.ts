// Application stages (M4): shortlisted job -> filled, verified application waiting for the human.
// The orchestrator registers these in registry.ts. Nothing here ever submits.
import type { RowStage, TickStage } from '../../stage.ts';
import { createInspectStage } from './inspect.ts';
import { createFillStage } from './fill.ts';
import { createNeedsInputResolver, needsInputResolverStage } from './needs-input.ts';
import { createApplicationPlannerStage, createPrepareStage } from './prepare.ts';
import { STAGE_NAMES, type ApplicationDeps } from './shared.ts';

export { createApplicationPlannerStage, createPrepareStage, createInspectStage, createFillStage, createNeedsInputResolver, needsInputResolverStage };
export { buildReviewPackage, type ApplicationDeps } from './shared.ts';

/** Build the stage set; pass fakes (adapters / documents / browser) in tests. */
export function createApplicationStages(over: Partial<ApplicationDeps> = {}) {
  return {
    planner: createApplicationPlannerStage(over) as TickStage,
    prepare: createPrepareStage(over),
    inspect: createInspectStage(over),
    fill: createFillStage(over),
    needsInputResolver: createNeedsInputResolver(over),
  };
}

/** Default wiring: Greenhouse adapter, real DocumentService (lazy), persistent-profile Chromium. */
export const applicationStages = createApplicationStages();

/** Tick stages, run before the row stages (planner creates rows; resolver resumes NEEDS_INPUT ones). */
export const applicationTickStages: TickStage[] = [applicationStages.planner, applicationStages.needsInputResolver];

/** Row stages in pipeline order. */
export const applicationRowStages: RowStage<'applications'>[] = [applicationStages.prepare, applicationStages.inspect, applicationStages.fill];

/** Stages that call the LLM (documents + answer drafts); skipped when no LLM is configured. */
export const APPLICATION_LLM_STAGE_NAMES: readonly string[] = [STAGE_NAMES.prepare, STAGE_NAMES.inspect];
