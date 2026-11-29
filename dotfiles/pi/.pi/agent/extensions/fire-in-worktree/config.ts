import { readFileSync } from 'node:fs';

const MODEL_REF = /^[^/]+\/./;

export type Review = 'standard' | 'thorough' | 'none';

export interface Reviewers {
  standard: string;
  thorough: string;
}

/**
 * fire.json: the agent's default model (the launching session's when absent), the model of the
 * subagents it delegates implementation to by the agent's model (no delegation for the others), and
 * the reviewer models by the agent's provider, `default` for the others, so that the review runs on
 * another provider than the agent.
 */
export interface FireConfig {
  model?: string;
  workerModels: Record<string, string>;
  reviewers: Record<string, Reviewers>;
}

/** Throws on a missing file, invalid JSON, or a malformed value. */
export function loadConfig(path: string): FireConfig {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
  const model = parsed?.model;
  if (model !== undefined && (typeof model !== 'string' || !MODEL_REF.test(model))) {
    throw new Error(`${path}: model must be "provider/modelId"`);
  }

  const workerModels = parsed?.workerModels ?? {};
  if (typeof workerModels !== 'object' || workerModels === null || Array.isArray(workerModels)) {
    throw new Error(`${path}: expected {"workerModels": {"<agent provider/modelId>": "<worker provider/modelId>"}}`);
  }

  for (const [agent, worker] of Object.entries(workerModels)) {
    if (!MODEL_REF.test(agent) || typeof worker !== 'string' || !MODEL_REF.test(worker)) {
      throw new Error(`${path}: workerModels.${agent} must map "provider/modelId" to "provider/modelId"`);
    }
  }

  const reviewers = parsed?.reviewers;
  if (typeof reviewers !== 'object' || reviewers === null || Array.isArray(reviewers)) {
    throw new Error(`${path}: expected {"reviewers": {"<provider>" | "default": {"standard", "thorough"}}}`);
  }

  for (const [provider, models] of Object.entries(reviewers)) {
    for (const review of ['standard', 'thorough'] as const) {
      const model = (models as Record<string, unknown> | null)?.[review];
      if (typeof model !== 'string' || !MODEL_REF.test(model)) {
        throw new Error(`${path}: reviewers.${provider}.${review} must be "provider/modelId"`);
      }
    }
  }

  return {
    model: model as string | undefined,
    workerModels: workerModels as Record<string, string>,
    reviewers: reviewers as Record<string, Reviewers>,
  };
}

export function reviewersFor(config: FireConfig, provider: string): Reviewers {
  const reviewers = config.reviewers[provider] ?? config.reviewers.default;
  if (!reviewers) throw new Error(`fire.json has no reviewers for provider ${provider}, nor a default`);

  return reviewers;
}
