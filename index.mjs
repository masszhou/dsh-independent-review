import z from '@deepseek-ai/schemastery';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DEFAULTS, EFFORT_LEVELS, resolveConfig, executeReview, safeEvent } from './src/manager.mjs';
import { createReviewer, PRESET } from './src/reviewer.mjs';
import { installPolicy, mainSession, taskAnchor } from './src/policy.mjs';

export const name = 'claude-review';
export const inject = ['tools', 'jobs', 'subagents', 'agentPresets', 'sandboxPolicy', 'workingDirectory', 'approval', 'llm', 'systemPrompt'];
export const Config = z.object({
  reviewPolicy: z.object({
    enabled: z.boolean().default(true),
    defaultRounds: z.number().default(1),
    maxRounds: z.number().default(3),
    remindBeforeStop: z.boolean().default(true),
    maxReminders: z.number().default(1),
  }).default({ ...DEFAULTS.reviewPolicy }),
  provider: z.string().default(DEFAULTS.provider),
  backend: z.union(['cell', 'podman']).default(DEFAULTS.backend),
  model: z.string().default(DEFAULTS.model).description('Exact Claude model ID. No caller model overrides.'),
  effort: z.union(EFFORT_LEVELS).default(DEFAULTS.effort).description('DSH reasoning effort requested by the profile. No caller effort overrides.'),
  image: z.string().default(DEFAULTS.image).description('Locally built tool image; resolved to immutable image ID before each run.'),
  podman: z.string().default(DEFAULTS.podman),
  runsRoot: z.string().default(DEFAULTS.runsRoot),
  maxTurns: z.number().default(DEFAULTS.maxTurns),
  maxBudgetUsd: z.number().default(DEFAULTS.maxBudgetUsd),
  timeoutMs: z.number().default(DEFAULTS.timeoutMs),
});

export const toolDescription = 'Start an independent, verification-first Claude review of a Git snapshot including eligible local changes. Requires Full access. Provide contracts and test commands. Reviewer runs offline tests in an isolated copy. Collect the job with job_output, cancel via job_kill. Check status and verdict separately. Treat reports as evidence, never apply patches blindly. Resolve confirmed defects in the main workspace and test fixes. Default one round. For the first review omit followUpReason or set it to "". For focused re-verification explain the material fix or resolved blocker in followUpReason. Never exceed the task limit.';
export const parameters = {
  type: 'object', additionalProperties: false,
  properties: {
    source: { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute path to the source Git repository root, not a reviewer cwd. Linked worktree and unsupported Git layouts fail closed.' },
    followUpReason: { type: 'string', maxLength: 2000, description: 'First review: omit or use the empty string "". Never write an initial review description here. Follow-ups: identify the confirmed issue or blocker, what changed and the precise check still needed.' },
    instructions: { type: 'string', minLength: 1, maxLength: 30000, description: 'Self-contained review scope, contracts, test commands and acceptance criteria. At most 30,000 characters.' },
  },
  required: ['source', 'instructions'],
};

export async function apply(ctx, input = {}) {
  const config = resolveConfig(input);
  const unregister = await ctx.agentPresets.register({ id: PRESET, name: 'Independent Claude review', plugins: [] });
  ctx.effect(() => unregister);
  const runClaude = createReviewer(ctx);
  const mark = installPolicy(ctx, config.reviewPolicy);
  const live = new Set();
  ctx.effect(() => () => Promise.allSettled([...live].map(async item => { item.controller.abort(); await item.done; })));
  ctx.effect(() => ctx.tools.register({
    name: 'claude_review', description: toolDescription, parameters,
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent?.session || exec.signal.aborted) throw new Error('LIVE_OWNER_REQUIRED');
      if (!mainSession(exec.agent.session)) throw new Error('REVIEW_MAIN_AGENT_REQUIRED');
      if (ctx.sandboxPolicy.resolve({ session: exec.agent.session }).mode !== 'danger-full-access') throw new Error('REVIEW_REQUIRES_HOST_FULL_ACCESS');
      if (!args || Object.keys(args).some(key => !['source', 'instructions', 'followUpReason'].includes(key)) || typeof args.source !== 'string' || Buffer.byteLength(args.source) > 4096 || !path.isAbsolute(args.source) || typeof args.instructions !== 'string' || !args.instructions.trim() || args.instructions.length > 30000) throw new Error('INVALID_REVIEW_ARGUMENTS');
      if ('followUpReason' in args && (typeof args.followUpReason !== 'string' || args.followUpReason.length > 2000)) throw new Error('INVALID_REVIEW_ARGUMENTS');
      const followUpReason = args.followUpReason?.trim() || undefined;
      const anchor = taskAnchor(ctx, exec.agent);
      if (live.size >= 1) throw new Error('REVIEW_ALREADY_RUNNING');
      const runId = randomUUID();
      const controller = new AbortController();
      const jobId = ctx.jobs.start({
        kind: 'claude-review', label: `Claude review: ${Array.from(path.basename(args.source)).slice(0, 80).join('')}`, owner: exec.agent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId }, outputLimitBytes: 16000,
        run(job) {
          const item = { controller, done: undefined };
          item.done = executeReview({
            source: args.source, instructions: args.instructions, followUpReason, anchor, config, runId, signal: controller.signal,
            parent: exec.agent, runClaude,
            onProgress: stage => job.updateProgress(stage),
          }).then(result => ({ status: result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'killed' : 'failed', result: JSON.stringify(result) }),
            error => ({ status: controller.signal.aborted ? 'killed' : 'failed', detail: safeEvent({ message: String(error.message).slice(0, 1000) }).message, result: JSON.stringify({ runId, status: 'failed' }) }))
            .finally(() => live.delete(item));
          live.add(item);
          return { cancel: () => controller.abort(), done: item.done };
        },
      });
      mark(exec.agent.session, anchor);
      return { jobId, runId, provider: config.provider, model: config.model, requestedEffort: config.effort, state: 'started', collectWith: 'job_output', cancelWith: 'job_kill' };
    },
  }));
}
