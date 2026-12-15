import z from '@deepseek-ai/schemastery';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DEFAULTS, EFFORT_LEVELS, resolveConfig, executeReview } from './src/manager.mjs';

export const name = 'claude-review';
export const inject = ['tools', 'jobs', 'subprocess', 'sandboxPolicy'];
export const Config = z.object({
  model: z.string().default(DEFAULTS.model).description('Exact Claude model ID. No caller model overrides.'),
  effort: z.union(EFFORT_LEVELS).default(DEFAULTS.effort).description('Claude Code effort requested by the profile. No caller effort overrides.'),
  image: z.string().default(DEFAULTS.image).description('Locally built tool image; resolved to immutable image ID before each run.'),
  podman: z.string().default(DEFAULTS.podman),
  runsRoot: z.string().default(DEFAULTS.runsRoot),
  maxTurns: z.number().default(DEFAULTS.maxTurns),
  maxBudgetUsd: z.number().default(DEFAULTS.maxBudgetUsd),
  timeoutMs: z.number().default(DEFAULTS.timeoutMs),
});

export const toolDescription = 'Requires Host Full access. Start an isolated Claude code review of a Git repository snapshot, including eligible uncommitted and untracked files. Claude can write and run counterexample tests in an offline container; the source repository and its Git metadata remain outside that container. Returns a job ID: collect with job_output or stop with job_kill. Reports and patches are retained; never merges them. Uses the Profile-configured review model and effort.';
export const parameters = {
  type: 'object', additionalProperties: false,
  properties: {
    source: { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute path to the source Git repository root, not a reviewer cwd. Linked worktree and unsupported Git layouts fail closed.' },
    instructions: { type: 'string', minLength: 1, maxLength: 30000, description: 'Self-contained review scope, contracts, test commands and acceptance criteria. At most 30,000 characters.' },
  },
  required: ['source', 'instructions'],
};

export function apply(ctx, input = {}) {
  const config = resolveConfig(input);
  const live = new Set();
  ctx.effect(() => () => Promise.allSettled([...live].map(async item => { item.controller.abort(); await item.done; })));
  ctx.effect(() => ctx.tools.register({
    name: 'claude_review', description: toolDescription, parameters,
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent?.session || exec.signal.aborted) throw new Error('LIVE_OWNER_REQUIRED');
      if (ctx.sandboxPolicy.resolve({ session: exec.agent.session }).mode !== 'danger-full-access') throw new Error('REVIEW_REQUIRES_HOST_FULL_ACCESS');
      if (!args || Object.keys(args).some(key => !['source', 'instructions'].includes(key)) || typeof args.source !== 'string' || Buffer.byteLength(args.source) > 4096 || !path.isAbsolute(args.source) || typeof args.instructions !== 'string' || !args.instructions.trim() || args.instructions.length > 30000) throw new Error('INVALID_REVIEW_ARGUMENTS');
      if (live.size >= 1) throw new Error('REVIEW_ALREADY_RUNNING');
      const runId = randomUUID();
      const controller = new AbortController();
      const jobId = ctx.jobs.start({
        kind: 'claude-review', label: `Claude review: ${Array.from(path.basename(args.source)).slice(0, 80).join('')}`, owner: exec.agent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId }, outputLimitBytes: 16000,
        run(job) {
          const item = { controller, done: undefined };
          item.done = executeReview({
            ...args, config, runId, signal: controller.signal,
            spawn: spec => ctx.subprocess.spawn(spec),
            onProgress: stage => job.updateProgress(stage),
          }).then(result => ({ status: result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'killed' : 'failed', result: JSON.stringify(result) }),
            error => ({ status: controller.signal.aborted ? 'killed' : 'failed', detail: String(error.message).slice(0, 1000), result: JSON.stringify({ runId, status: 'failed' }) }))
            .finally(() => live.delete(item));
          live.add(item);
          return { cancel: () => controller.abort(), done: item.done };
        },
      });
      return { jobId, runId, model: config.model, requestedEffort: config.effort, state: 'started', collectWith: 'job_output', cancelWith: 'job_kill' };
    },
  }));
}
