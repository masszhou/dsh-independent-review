import { createHash, randomUUID } from 'node:crypto';

export const POLICY = Object.freeze({ enabled: true, defaultRounds: 1, maxRounds: 3, remindBeforeStop: true, maxReminders: 1 });

export function reviewPolicy(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !Object.hasOwn(POLICY, k))) throw new Error('INVALID_REVIEW_POLICY');
  const p = { ...POLICY, ...input };
  if (typeof p.enabled !== 'boolean' || typeof p.remindBeforeStop !== 'boolean' ||
      p.defaultRounds !== 1 || ![1, 2, 3].includes(p.maxRounds) || ![0, 1].includes(p.maxReminders)) {
    throw new Error('INVALID_REVIEW_POLICY');
  }
  return Object.freeze(p);
}

export const mainSession = session => session && session.header?.origin !== 'subagent'
  && !(session.header?.delegationDepth > 0) && !session.id?.startsWith('claude-review-');

export function taskAnchor(ctx, agent) {
  const goal = ctx.get?.('goals')?.get(agent);
  const human = agent.session.deriveMessages?.().findLast(m => m.source.kind === 'user');
  const key = goal && goal.phase !== 'complete' ? ['goal', goal.id] : ['request', human?.id ?? agent.id];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

function instruction(max) {
  return `Independent review policy for the lead agent:
After your own tests, before final delivery or push, call claude_review once for substantial features, cross-module refactors, changes to APIs, data models, permissions, privacy, credentials, concurrency, migrations or irreversible behavior, and when explicitly requested. Skip minor local fixes, formatting, docs, translation, small UI tweaks and experiments unless high-risk or requested. Respect explicit opt-outs and data-sharing restrictions. Within the enabled policy and authorized scope, proceed without asking for confirmation each round. If review is unavailable, report the gap without bypassing restrictions.
Use a stable candidate. Supply the requirements, affected paths, normal and failure cases, test commands and limitations without suggesting a verdict. Collect via job_output after notification. Verify status, verdict, evidence and artifacts. Resolve disagreements by running experiments. The lead owns the decision. Fix confirmed defects and run regression tests.
Default 1 round, hard maximum ${max} per task. On the first call omit followUpReason or pass "" if the interface requires a value. Stop after a verified minimal fix. Only request a focused follow-up for material changes after confirmed defects or a resolved verification blocker. For follow-ups supply a specific nonempty followUpReason. Never repeat a general audit, argue over speculation, reset the budget or change models. If blocked or out of credit, stop and disclose the gap. Report rounds, findings, fixes, remaining risks and cumulative usage.`;
}

// This signal is deliberately conservative. The agent still decides whether
// this is a stable deliverable, an intermediate turn, or an explicit exemption.
export function needsReminder(files) {
  const code = files.filter(f => !f.binary &&
    !/(^|\/)(docs?|tests?|__tests__|fixtures?|vendor|dist|build|node_modules|coverage|generated)\//i.test(f.path) &&
    !/\.(?:test|spec|min)\./i.test(f.path) &&
    /\.(?:[cm]?[jt]sx?|py|go|rs|java|swift|cpp|cc|c|h|cs|rb|kt|php|sql|sh|vue|svelte|dart|scala|lua|exs?)$/i.test(f.path));
  return code.length >= 5 || code.reduce((n, f) => n + f.added + f.deleted, 0) >= 250 ||
    code.some(f => /(?:^|[\/._-])(?:auth|authorization|permissions?|credentials?|privacy|sandbox|migrations?|crypto|security)(?:[\/._-]|$)/i.test(f.path));
}

export function installPolicy(ctx, config) {
  const handled = new WeakMap();
  const mark = (session, anchor) => handled.set(session, anchor);
  if (!config.enabled) return mark;
  ctx.systemPrompt.section({
    name: 'claude-review:lead-policy', order: 10165, interpolate: false,
    text: ({ session }) => mainSession(session) ? instruction(config.maxRounds) : '',
    retirement: 'The independent review plugin and its automatic review instructions have been unloaded.',
  });
  if (!config.remindBeforeStop || config.maxReminders === 0) return mark;

  const changes = new WeakMap();
  const stopping = new WeakMap();
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      stopping.delete(session);
      changes.delete(session);
    } else if (event.type === 'workspace/changes' && mainSession(session)) {
      changes.set(session, { turn: event.data.turn, seq: event.seq });
      // If the recorder was mounted later, our stopping listener has already
      // run. DSH publishes the summary immediately after appending the event.
      const pending = stopping.get(session);
      if (pending?.turn === event.data.turn) queueMicrotask(() => {
        if (stopping.get(session) === pending) remind(pending);
      });
    }
  });
  ctx.on('agent/turn-stopping', payload => {
    if (!mainSession(payload.agent.session)) return;
    stopping.set(payload.agent.session, payload);
    remind(payload);
  });
  function remind({ agent, turn, signal }) {
    const { session } = agent;
    const change = changes.get(session);
    if (!change || change.turn !== turn || signal.aborted || !mainSession(session)) return;
    try {
      const summary = ctx.get('workspaceChanges')?.summary(session.id, change.seq);
      if (!summary || !needsReminder(summary.files) || agent.inbox.nextStep.length ||
          ctx.sandboxPolicy.resolve({ session }).mode !== 'danger-full-access' ||
          ctx.jobs.list(agent.id).some(j => ['running', 'stopping'].includes(j.status))) return;
      const anchor = taskAnchor(ctx, agent);
      if (handled.get(session) === anchor) return;
      const messages = session.deriveMessages();
      if (messages.some(m => m.source.kind === 'claude-review-reminder' && m.source.anchor === anchor)) return;
      for (let i = messages.length - 1; i >= 0; i--) {
        const { source, content } = messages[i];
        if (source.kind === 'user') break;
        if (source.kind === 'model' && content.some(b => b.type === 'tool-call' && b.name === 'claude_review')) return;
      }
      mark(session, anchor);
      agent.steer({
        id: randomUUID(), role: 'user',
        source: { kind: 'claude-review-reminder', form: 'notice', summary: 'Check independent review before delivery', anchor },
        content: [{ type: 'text', text: '检测到较大或高风险代码改动。若候选已稳定且本任务尚未审阅，请在交付前执行一次 claude_review。若属中间步骤、用户要求跳过或符合豁免条件，不要启动审阅。已审阅时不要重复调用。' }],
      });
    } catch (error) {
      // A reminder must never turn a valid agent response into a failed turn.
      ctx.logger.warn('Independent review reminder unavailable: ' + error.name);
    }
  }
  return mark;
}
