import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import {
  REVIEW_TOOLS, buildClaudeOptions, claudeEnvironment, workspacePath, fileScript, createAudit,
  createReviewTools, managedSpawnSpec, sdkProcess, runClaudeWithSdk, localManagedSpawn,
  KNOWN_BUILTIN_METADATA, DENIED_NATIVE_TOOLS, processGroupObservation, utf8Page,
} from '../src/claude.mjs';

const model = 'claude-sonnet-5-5';
const init = () => ({ type: 'system', subtype: 'init', model, tools: [...REVIEW_TOOLS],
  mcp_servers: [{ name: 'review', status: 'connected' }], plugins: [], skills: [], agents: [], permissionMode: 'dontAsk', claude_code_version: '2.1.263' });
const assistant = (content = [{ type: 'text', text: 'Report' }], actual = model) => ({ type: 'assistant', message: { model: actual, content } });
const result = (overrides = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'Report',
  modelUsage: { [model]: { inputTokens: 10, outputTokens: 2 } }, total_cost_usd: 0.001, num_turns: 1, permission_denials: [], ...overrides });
const proposal = (name, input, id = 'call-1') => assistant([{ type: 'tool_use', id, name: `mcp__review__${name}`, input }]);
const fakeTool = (name, description, inputSchema, handler) => ({ name, description, inputSchema, handler });
function readyAudit(events = []) {
  const audit = createAudit(model, event => events.push(event));
  audit.consume(init()); audit.consume(assistant());
  return audit;
}
function fakeHandle() {
  let resolveDone;
  const h = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    done: new Promise(resolve => { resolveDone = resolve; }), terminated: 0, waited: 0,
    terminate() { this.terminated++; resolveDone({ exitCode: 0, signal: null }); },
    async waitForExit() { this.waited++; return true; } };
  return h;
}
function sdkFixture(messages = [init(), assistant(), result()], { during, closeThrows = false, spawnEnabled = true } = {}) {
  const handle = fakeHandle();
  const state = { handle, calls: 0, closed: 0 };
  const sdk = { tool: fakeTool, createSdkMcpServer(options) { state.server = options; return { type: 'sdk', name: options.name, instance: {} }; },
    query({ prompt, options }) {
      state.calls++; state.options = options;
      assert.equal(prompt, 'Review bounded task');
      if (spawnEnabled) options.spawnClaudeCodeProcess({ command: '/offline-fake-claude', args: ['--print'], cwd: options.cwd, env: options.env, signal: options.abortController.signal });
      return {
        async *[Symbol.asyncIterator]() { for (const message of messages) { yield message; await during?.(message, state); } },
        close() { state.closed++; if (closeThrows) throw Error('close'); },
      };
    } };
  return { sdk, state, input: { cwd: '/empty-host-cwd', prompt: 'Review bounded task', backend: { execute: async () => { throw Error('unexpected backend'); } },
    spawn: spec => { state.spec = spec; return handle; } } };
}

test('options pin tool and configuration policy without hook/security contradictions', async () => {
  const options = buildClaudeOptions({ cwd: '/empty', model, env: {}, signalController: new AbortController(), mcpServer: { type: 'sdk' }, maxTurns: 30, maxBudgetUsd: 3 });
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.skills, []);
  assert.deepEqual(options.plugins, []);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.allowedTools, REVIEW_TOOLS);
  assert.deepEqual(options.disallowedTools, DENIED_NATIVE_TOOLS);
  assert.equal(options.settings.skillOverrides.doctor, 'off');
  assert.equal(options.permissionMode, 'dontAsk');
  assert.equal(options.permissionPrompts, 'none');
  assert.equal(options.hooks, undefined);
  assert.equal(options.settings.disableAllHooks, true);
  assert.equal(options.settings.disableClaudeAiConnectors, true);
  assert.equal(options.settings.disableBundledSkills, true);
  assert.equal(options.settings.autoMemoryEnabled, false);
  assert.equal(options.settings.syncClaudeAiSkills, false);
  assert.equal(options.settings.syncClaudeAiPlugins, false);
  assert.deepEqual(options.settings.fallbackModel, []);
  assert.deepEqual(options.supportedDialogKinds, []);
  assert.deepEqual(await options.onUserDialog({}), { behavior: 'cancelled' });
  assert.deepEqual(await options.onElicitation({}), { action: 'decline' });
  assert.equal(options.persistSession, false);
});

test('all built-in model aliases derive from the sole requested model', () => {
  for (const selected of ['claude-sonnet-5-5', 'claude-opus-4-8']) {
    const options = buildClaudeOptions({ model: selected, env: {} });
    assert.equal(options.model, selected);
    for (const key of ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) {
      assert.equal(options.env[key], selected);
    }
    assert.deepEqual(options.settings.availableModels, [selected]);
    assert.equal(options.settings.enforceAvailableModels, true);
    assert.equal(options.settings.enforceDefaultModelRestriction, undefined);
    assert.equal(options.env.CLAUDE_CODE_EFFORT_LEVEL, 'high');
    assert.equal(options.env.CLAUDE_CODE_ENABLE_CFC, '0');
  }
});

test('callers and ambient environment cannot override internally derived model aliases', () => {
  for (const key of ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) {
    assert.throws(() => buildClaudeOptions({ model, env: { [key]: 'claude-unapproved-model' } }), /ENV_NOT_ALLOWED/);
    assert.throws(() => buildClaudeOptions({ model, env: { [key]: model } }), /ENV_NOT_ALLOWED/);
    const previous = process.env[key];
    try {
      process.env[key] = 'claude-unapproved-ambient-model';
      assert.equal(claudeEnvironment()[key], undefined);
      assert.equal(buildClaudeOptions({ model, env: {} }).env[key], model);
    } finally { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
  }
  for (const invalid of [undefined, '', ' ', 'model\0suffix']) assert.throws(() => buildClaudeOptions({ model: invalid }), /INVALID_MODEL/);
});

test('alias pinning does not relax actual model or usage enforcement', () => {
  const options = buildClaudeOptions({ model, env: {} });
  const audit = readyAudit();
  assert.equal(options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, model);
  assert.throws(() => audit.consume(result({ modelUsage: { [model]: { inputTokens: 10 }, 'claude-haiku-4-5-20251001': { inputTokens: 1246, outputTokens: 14 } } })), /MODEL_MISMATCH/);
});

test('environment has explicit allowlist and cannot inject provider/fallback/runtime settings', () => {
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'NODE_OPTIONS', 'ANTHROPIC_MODEL', 'DSH_TOKEN', 'CLAUDE_CODE_REFUSAL_FALLBACK_MODEL']) {
    assert.throws(() => claudeEnvironment({ [key]: 'private' }), /CLAUDE_ENV_NOT_ALLOWED/);
    assert.equal(claudeEnvironment()[key], undefined);
  }
  assert.equal(claudeEnvironment().CLAUDE_CODE_EFFORT_LEVEL, 'high');
  assert.equal(claudeEnvironment().CLAUDE_CODE_ENABLE_CFC, '0');
});

// Execute the actual generated Node body against a bounded in-memory fs seam.
// No /workspace mount, Host task-file write, shell or model is required.
function runReadProgram(bytes, args) {
  const script = fileScript('read', { path: 'page.txt', offset: 0, maxBytes: 8192, ...args });
  const body = script.slice(script.indexOf('\n') + 1, script.lastIndexOf('\nDSH_REVIEW_NODE'));
  const stats = { isFile: () => true, isSymbolicLink: () => false, nlink: 1, size: bytes.length };
  let output, bytesRead = 0;
  const fs = {
    constants: fsConstants,
    realpathSync(p) {
      if (p === '/workspace' || p === '/proc/self/fd/10') return '/workspace';
      if (p === '/proc/self/fd/11' || p === '/proc/self/fd/10/page.txt') return '/workspace/page.txt';
      throw Error('unexpected fake path');
    },
    openSync: p => p === '/workspace' ? 10 : 11,
    lstatSync: () => stats, fstatSync: () => stats, closeSync() {},
    readSync(fd, buffer, bufferOffset, length, offset) {
      assert.equal(fd, 11);
      const count = offset >= bytes.length ? 0 : bytes.copy(buffer, bufferOffset, offset, Math.min(bytes.length, offset + length));
      bytesRead += count;
      return count;
    },
  };
  runInNewContext(body, { Buffer, TextDecoder, require: name => {
    if (name === 'node:fs') return fs;
    if (name === 'node:path') return path;
    throw Error('unexpected generated dependency');
  }, console: { log: value => { output = JSON.parse(value); } } });
  return { ...output, actualBytesRead: bytesRead };
}

test('Review2 F7 generated read program returns complete UTF-8 page boundaries', () => {
  const bytes = Buffer.from('漢字漢字');
  const page = runReadProgram(bytes, { offset: 0, maxBytes: 4 });
  assert.ok(!page.text.includes('\uFFFD'), `corrupt page: ${JSON.stringify(page.text)}`);
  assert.equal(page.text, '漢');
  assert.equal(page.nextOffset, 3);
});

test('UTF-8 pages reconstruct exact bytes across CJK emoji BOM and combining characters', () => {
  const source = '\uFEFFLatin€漢💩e\u0301\uFFFD終';
  for (const maxBytes of [4, 5, 6, 7, 8, 8192]) {
    const bytes = Buffer.from(source);
    let offset = 0, text = '';
    do {
      const page = runReadProgram(bytes, { offset, maxBytes });
      assert.equal(page.offset, offset);
      assert.equal(page.encoding, 'utf-8');
      assert.ok(page.actualBytesRead <= maxBytes);
      assert.ok(page.nextOffset > offset);
      assert.equal(page.nextOffset - offset, Buffer.byteLength(page.text));
      text += page.text; offset = page.nextOffset;
      if (!page.truncated) break;
    } while (true);
    assert.equal(text, source);
    assert.equal(offset, bytes.length);
  }
});

test('UTF-8 read rejects nonboundary offsets, undersized pages, invalid binary and truncated EOF', () => {
  const bytes = Buffer.from('漢€💩');
  for (const offset of [1, 2, 4, 5, 7, 8, 9]) assert.throws(() => runReadProgram(bytes, { offset, maxBytes: 8192 }), /UTF8_OFFSET_NOT_BOUNDARY/);
  for (const [text, maxBytes] of [['漢', 1], ['€', 2], ['💩', 3]]) assert.throws(() => runReadProgram(Buffer.from(text), { maxBytes }), /UTF8_PAGE_TOO_SMALL/);
  for (const invalid of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82]]) {
    assert.throws(() => runReadProgram(Buffer.from(invalid), {}), /UTF8_UNSUPPORTED_ENCODING/);
  }
  assert.throws(() => utf8Page(Buffer.alloc(0), 0, 10), /FILE_CHANGED_DURING_READ/);
});

test('UTF-8 read enforces the 8192 byte budget and never returns an empty truncated page', () => {
  const source = '漢'.repeat(6000), bytes = Buffer.from(source);
  let offset = 0, text = '';
  while (offset < bytes.length) {
    const page = runReadProgram(bytes, { offset, maxBytes: 8192 });
    assert.ok(page.actualBytesRead <= 8192);
    assert.ok(page.text.length > 0);
    assert.ok(page.nextOffset > offset);
    text += page.text; offset = page.nextOffset;
  }
  assert.equal(text, source);
  for (const empty of [runReadProgram(Buffer.alloc(0), {}), runReadProgram(bytes, { offset: bytes.length }), runReadProgram(bytes, { offset: bytes.length + 10 })]) {
    assert.equal(empty.text, ''); assert.equal(empty.truncated, false); assert.equal(empty.nextOffset, empty.offset);
  }
  for (const maxBytes of [0, -1, 8193, 1.5]) assert.throws(() => runReadProgram(bytes, { maxBytes }), /INVALID_READ_RANGE/);
  assert.throws(() => runReadProgram(bytes, { offset: Number.MAX_SAFE_INTEGER + 1 }), /INVALID_READ_RANGE/);
});

test('Review2 F9 server-side assistant stream and result blocks fail closed', () => {
  for (const type of ['server_tool_use', 'mcp_tool_use', 'computer_use', 'code_execution_tool_use', 'web_search_tool_result']) {
    assert.throws(() => readyAudit().consume(assistant([{ type, id: 'foreign', name: 'web_search', input: {} }])), /CLAUDE_/);
    assert.throws(() => readyAudit().consume({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type, id: 'foreign', name: 'web_search' } } }), /CLAUDE_/);
  }
  assert.throws(() => readyAudit().consume({ type: 'user', message: { content: [{ type: 'web_search_tool_result', tool_use_id: 'foreign', content: [] }] } }), /CLAUDE_/);
});

test('normal non-tool blocks remain supported while all foreign execution/result blocks fail closed', () => {
  const blocks = [{ type: 'text', text: 'answer' }, { type: 'thinking', thinking: 'reason', signature: 'sig' }, { type: 'redacted_thinking', data: 'redacted' }];
  const audit = readyAudit();
  assert.doesNotThrow(() => audit.consume(assistant(blocks)));
  for (const block of blocks) assert.doesNotThrow(() => audit.consume({ type: 'stream_event', event: { type: 'content_block_start', content_block: block } }));
  assert.doesNotThrow(() => audit.consume({ type: 'stream_event', event: { type: 'message_start', message: { model, content: blocks } } }));
  assert.doesNotThrow(() => audit.consume({ type: 'user', message: { content: [{ type: 'text', text: 'prompt' }] } }));
  const forbidden = ['server_tool_use', 'mcp_tool_use', 'computer_use', 'code_execution_tool_use', 'mcp_tool_result',
    'web_search_tool_result', 'web_fetch_tool_result', 'code_execution_tool_result', 'bash_code_execution_tool_result', 'tool_search_tool_result', 'future_unknown_block'];
  for (const type of forbidden) {
    const block = { type, id: 'foreign', name: 'web_search', input: { hidden: 'never-log-me' } };
    for (const message of [assistant([block]), { type: 'stream_event', event: { type: 'content_block_start', content_block: block } },
      { type: 'stream_event', event: { type: 'message_start', message: { model, content: [block] } } },
      { type: 'user', message: { content: [block] } }]) {
      const events = [];
      assert.throws(() => readyAudit(events).consume(message), /UNKNOWN_CONTENT_BLOCK/);
      assert.ok(!JSON.stringify(events).includes('never-log-me'));
    }
    assert.throws(() => readyAudit().consume(assistant([block], '<synthetic>')), /SYNTHETIC_TOOL/);
  }
  const nested = readyAudit(); nested.consume(proposal('exec', { script: 'true' }));
  assert.throws(() => nested.consume({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'web_search_tool_result', content: [] }] }] } }), /UNKNOWN_CONTENT_BLOCK/);
  assert.doesNotThrow(() => readyAudit().consume(assistant([{ type: 'text', text: 'error text only' }], '<synthetic>')));
});

test('read/write reject lexical escape and encode command metacharacters as data', () => {
  for (const value of ['/etc/passwd', '/workspace2/a', '../a', '/workspace/../a', '/workspace', '', 'a\0b']) assert.throws(() => workspacePath(value));
  assert.equal(workspacePath('src/a.mjs'), '/workspace/src/a.mjs');
  const content = "'\nDSH_REVIEW_NODE\n$(touch /host-escape)\n";
  const script = fileScript('write', { path: 'a\nquoted', content });
  assert.ok(!script.includes(content));
  assert.ok(script.startsWith("node <<'DSH_REVIEW_NODE'"));
  const encoded = script.match(/Buffer\.from\('([A-Za-z0-9+/=]+)'/)[1];
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString()), { operation: 'write', path: '/workspace/a\nquoted', content });
  assert.match(script, /O_NOFOLLOW/);
  assert.match(script, /st\.nlink !== 1/);
  assert.match(script, /realpathSync/);
});

test('init audit fails closed on extra native tools, disconnected MCP, plugin, skill, agent and model', () => {
  const changes = [
    { tools: [...REVIEW_TOOLS, 'Bash'] }, { tools: ['mcp__review__exec'] }, { tools: [REVIEW_TOOLS[0], REVIEW_TOOLS[0], REVIEW_TOOLS[1]] },
    { mcp_servers: [{ name: 'review', status: 'pending' }] }, { mcp_servers: [{ name: 'review', status: 'connected' }, { name: 'extra', status: 'connected' }] },
    { plugins: [{ name: 'plugin' }] }, { skills: ['skill'] }, { agents: ['agent'] }, { permissionMode: 'bypassPermissions' }, { model: 'different' },
  ];
  for (const change of changes) assert.throws(() => createAudit(model).consume({ ...init(), ...change }));
  assert.throws(() => createAudit(model).consume(assistant()), /INIT_REQUIRED/);
});

test('actual model audited at stream, assistant and usage surfaces', () => {
  for (const message of [
    { type: 'stream_event', event: { type: 'message_start', message: { model: 'different' } } },
    assistant(undefined, 'different'), result({ modelUsage: { other: {} } }),
    { type: 'system', subtype: 'model_refusal_fallback' },
    { type: 'system', subtype: 'hook_started' },
  ]) assert.throws(() => readyAudit().consume(message));
  const audit = readyAudit();
  audit.consume({ type: 'stream_event', event: { type: 'message_start', message: { model } } });
  audit.consume(result());
  assert.deepEqual(audit.result().models, [model]);
  assert.match(audit.result().modelGuarantee, /does not prove/);
});

test('model mismatch records concrete expected actual and source before rejection', () => {
  for (const [source, message] of [
    ['stream.message_start', { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-unexpected-fixture' } } }],
    ['assistant', assistant(undefined, 'claude-unexpected-fixture')],
    ['result.modelUsage', result({ modelUsage: { 'claude-unexpected-fixture': { inputTokens: 5 } } })],
  ]) {
    const events = [], audit = readyAudit(events);
    assert.throws(() => audit.consume(message), /MODEL_MISMATCH/);
    const evidence = events.find(e => e.stage === 'model-observed' && e.matches === false);
    assert.deepEqual(evidence, { stage: 'model-observed', source, expected: model, actual: 'claude-unexpected-fixture', matches: false, actualTruncated: false });
    assert.ok(events.indexOf(evidence) < events.findIndex(e => e.stage === 'policy-rejected'));
  }
});

test('result usage is captured before rejection with only finite nonnegative numeric fields', () => {
  const events = [], audit = readyAudit(events);
  const modelUsage = { [model]: { inputTokens: 10, outputTokens: 2, costUSD: 0.01, canonicalModel: 'credential-secret' },
    'claude-unexpected-fixture': { inputTokens: 4, outputTokens: 1, costUSD: 0.001, contextWindow: 200000,
      cacheReadInputTokens: -1, thinkingTokens: Infinity, webSearchRequests: '12', unknown: 'credential-secret' } };
  assert.throws(() => audit.consume(result({ modelUsage, duration_ms: 500, duration_api_ms: 300, result: 'raw report secret' })), /MODEL_MISMATCH/);
  const usage = events.find(e => e.stage === 'result-usage-observed');
  assert.deepEqual(usage.modelUsage, [
    { model, inputTokens: 10, outputTokens: 2, costUSD: 0.01 },
    { model: 'claude-unexpected-fixture', inputTokens: 4, outputTokens: 1, costUSD: 0.001, contextWindow: 200000 },
  ]);
  assert.equal(usage.modelCount, 2);
  assert.equal(usage.durationMs, 500);
  assert.equal(audit.state.usage.modelUsage['claude-unexpected-fixture'].inputTokens, 4);
  assert.ok(events.indexOf(usage) < events.findIndex(e => e.stage === 'model-observed' && !e.matches));
  assert.ok(!JSON.stringify(events).includes('credential-secret'));
  assert.ok(!JSON.stringify(events).includes('raw report secret'));
  assert.ok(!JSON.stringify(audit.state.usage).includes('credential-secret'));
  const failedEvents = [], failedAudit = readyAudit(failedEvents);
  assert.throws(() => failedAudit.consume(result({ is_error: true, modelUsage })), /UNSUCCESSFUL_RESULT/);
  assert.equal(failedEvents.find(e => e.stage === 'result-usage-observed').modelCount, 2);
});

test('usage diagnostics bound model labels and model count', () => {
  const events = [], audit = readyAudit(events);
  const modelUsage = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`model-${i}-${'x'.repeat(200)}`, { inputTokens: i }]));
  assert.throws(() => audit.consume(result({ modelUsage })), /MODEL_MISMATCH/);
  const usage = events.find(e => e.stage === 'result-usage-observed');
  assert.equal(usage.modelCount, 70);
  assert.equal(usage.modelUsage.length, 64);
  assert.equal(usage.truncated, true);
  assert.ok(usage.modelUsage.every(row => row.model.length <= 128));
  assert.equal(events.find(e => e.stage === 'model-observed' && !e.matches).actualTruncated, true);
});

test('synthetic placeholders are not actual model observations and cannot emit tools', () => {
  const audit = createAudit(model);
  audit.consume(init());
  audit.consume({ ...assistant([{ type: 'text', text: 'API error' }], '<synthetic>'), error: 'unknown' });
  assert.equal(audit.state.models.size, 0);
  assert.equal(audit.state.syntheticMessages, 1);
  assert.throws(() => audit.consume(assistant([{ type: 'tool_use', id: 'evil', name: REVIEW_TOOLS[0], input: {} }], '<synthetic>')), /SYNTHETIC_TOOL/);
  assert.throws(() => audit.consume(assistant(undefined, 'synthetic')), /MODEL_MISMATCH/);
  assert.throws(() => audit.consume(result({ is_error: true })), /UNSUCCESSFUL_RESULT/);
});

test('unknown native/model tools and reused tool IDs fail closed', () => {
  const audit = readyAudit();
  assert.throws(() => audit.consume(assistant([{ type: 'tool_use', id: 'bad', name: 'Bash', input: {} }])), /UNKNOWN_TOOL/);
  assert.throws(() => audit.consume({ type: 'tool_progress', tool_name: 'Bash', tool_use_id: 'bad' }), /UNKNOWN_NATIVE_TOOL/);
  audit.consume(proposal('exec', { script: 'true' }));
  audit.consume(proposal('exec', { script: 'true' }));
  assert.throws(() => audit.consume(proposal('exec', { script: 'false' })), /TOOL_ID_REUSED/);
});

test('MCP handler performs only backend execution and records distinct evidence stages', async () => {
  const events = [], calls = [];
  const audit = readyAudit(events);
  const args = { script: 'printf test' };
  audit.consume(proposal('exec', args));
  const bridge = createReviewTools({ backend: { async execute(script, options) { calls.push({ script, options }); return { executionId: 'execution-1', exitCode: 0, stdout: 'test', stderr: '', truncated: false }; } },
    audit, signal: new AbortController().signal, deadline: Date.now() + 60000, onEvent: e => events.push(e), sdk: { tool: fakeTool } });
  const response = await bridge.tools[0].handler(args);
  audit.consume({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] } });
  assert.equal(response.isError, false);
  assert.equal(calls[0].script, 'printf test');
  assert.equal(calls[0].options.timeoutMs, 30000);
  assert.deepEqual(events.filter(e => e.toolUseId).map(e => e.stage), ['proposed', 'handler-started', 'handler-finished', 'native']);
  assert.equal(events.find(e => e.stage === 'handler-finished').executionId, 'execution-1');
  assert.ok(!JSON.stringify(events).includes('printf test'));
});

test('MCP read/write execute encoded container scripts and reject uncorrelated calls', async () => {
  const audit = readyAudit(), scripts = [];
  const bridge = createReviewTools({ backend: { async execute(script) { scripts.push(script); return { exitCode: 0 }; } }, audit,
    signal: new AbortController().signal, deadline: Date.now() + 60000, sdk: { tool: fakeTool } });
  for (const [name, args] of [['read', { path: 'src/file' }], ['write', { path: 'src/file', content: 'hello' }]]) {
    audit.consume(proposal(name, args, name));
    await bridge.tools.find(t => t.name === name).handler(args);
  }
  assert.equal(scripts.length, 2);
  assert.ok(scripts.every(s => s.startsWith('node <<')));
  await assert.rejects(bridge.tools[0].handler({ script: 'unproposed' }), /CORRELATION_FAILED/);
  for (const t of bridge.tools) assert.ok(z.object(t.inputSchema));
});

test('MCP execution failure is fatal and is never retried', async () => {
  let calls = 0, fatal;
  const audit = readyAudit(); const args = { script: 'sleep 10' };
  audit.consume(proposal('exec', args));
  const bridge = createReviewTools({ backend: { async execute() { calls++; throw Error('timeout'); } }, audit,
    signal: new AbortController().signal, deadline: Date.now() + 60000, onFatal: error => { fatal = error; }, sdk: { tool: fakeTool } });
  await assert.rejects(bridge.tools[0].handler(args), /timeout/);
  await bridge.drain();
  assert.equal(calls, 1);
  assert.match(fatal.message, /HANDLER_FAILED/);
});

test('Review F5 CX7 identical parallel proposals each receive one ordered claim', () => {
  const audit = readyAudit();
  const input = { script: 'git status' };
  audit.consume(assistant([
    { type: 'tool_use', id: 'a', name: REVIEW_TOOLS[0], input },
    { type: 'tool_use', id: 'b', name: REVIEW_TOOLS[0], input },
  ]));
  assert.equal(audit.claim(REVIEW_TOOLS[0], input), 'a');
  assert.equal(audit.claim(REVIEW_TOOLS[0], input), 'b');
  assert.throws(() => audit.claim(REVIEW_TOOLS[0], input), /CORRELATION_FAILED/);
});

test('identical parallel handlers execute once per proposal and disclose FIFO correlation', async () => {
  const events = [], audit = readyAudit(events), input = { script: 'printf same' };
  audit.consume(assistant(['a', 'b'].map(id => ({ type: 'tool_use', id, name: REVIEW_TOOLS[0], input }))));
  let calls = 0;
  const bridge = createReviewTools({ audit, backend: { async execute() { return { exitCode: 0, executionId: `execution-${++calls}` }; } },
    signal: new AbortController().signal, deadline: Date.now() + 60000, onEvent: e => events.push(e), sdk: { tool: fakeTool } });
  await Promise.all([bridge.tools[0].handler(input), bridge.tools[0].handler(input)]);
  assert.equal(calls, 2);
  assert.deepEqual(events.filter(e => e.stage === 'handler-started').map(e => [e.toolUseId, e.correlationMode]), [['a', 'fifo-identical'], ['b', 'fifo-identical']]);
  assert.deepEqual(events.filter(e => e.stage === 'handler-finished').map(e => e.executionId), ['execution-1', 'execution-2']);
  await assert.rejects(bridge.tools[0].handler(input), /CORRELATION_FAILED/);
  assert.equal(calls, 2);
});

test('authoritative tool ID wins when supplied but cannot bypass raw fingerprint or reuse protection', () => {
  const audit = readyAudit(), input = { script: 'same' };
  audit.consume(assistant(['a', 'b'].map(id => ({ type: 'tool_use', id, name: REVIEW_TOOLS[0], input }))));
  assert.equal(audit.claim(REVIEW_TOOLS[0], input, 'b'), 'b');
  assert.equal(audit.state.proposed.get('b').correlationMode, 'sdk-tool-use-id');
  assert.equal(audit.claim(REVIEW_TOOLS[0], input), 'a');
  assert.throws(() => audit.claim(REVIEW_TOOLS[0], input, 'b'), /CORRELATION_FAILED/);
  assert.throws(() => audit.claim(REVIEW_TOOLS[0], input, 'unknown'), /CORRELATION_FAILED/);
  const mismatch = readyAudit(); mismatch.consume(proposal('exec', input));
  assert.throws(() => mismatch.claim(REVIEW_TOOLS[0], { script: 'different' }, 'call-1'), /CORRELATION_FAILED/);
});

test('native input rejection becomes unexecuted only after handler admission closes and drains', async () => {
  const events = [], audit = readyAudit(events), input = { path: 'a', content: 'x'.repeat(8193) };
  audit.consume(proposal('write', input));
  audit.consume({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', is_error: true,
    content: 'Input validation error: private-input-must-not-be-logged' }] } });
  audit.consume(result());
  assert.equal(audit.state.proposed.get('call-1').terminalStatus, undefined);
  assert.throws(() => audit.finalizeNativeRejections(), /HANDLERS_NOT_CLOSED/);
  assert.throws(() => audit.result(), /UNFINISHED_TOOL/);
  let calls = 0;
  const bridge = createReviewTools({ audit, backend: { async execute() { calls++; return { exitCode: 0 }; } },
    signal: new AbortController().signal, deadline: Date.now() + 60000, sdk: { tool: fakeTool } });
  bridge.stop(); await bridge.drain(); audit.finalizeNativeRejections();
  assert.equal(audit.result().text, 'Report');
  assert.equal(audit.state.proposed.get('call-1').terminalStatus, 'native-rejected-unexecuted');
  assert.equal(audit.state.proposed.get('call-1').finished, undefined);
  assert.equal(events.find(e => e.stage === 'native-rejected-unexecuted').errorClassification, 'input-validation');
  assert.ok(!JSON.stringify(events).includes('private-input-must-not-be-logged'));
  await assert.rejects(bridge.tools[2].handler(input), /RUN_STOPPED/);
  assert.equal(calls, 0);
});

test('native success without handler, unknown result, malformed error and running handler remain failures', () => {
  const native = (is_error, id = 'call-1') => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } });
  for (const flag of [false, undefined]) {
    const audit = readyAudit(); audit.consume(proposal('exec', { script: 'true' })); audit.consume(native(flag)); audit.consume(result());
    audit.stopClaims(); audit.finalizeNativeRejections();
    assert.throws(() => audit.result(), /UNFINISHED_TOOL/);
  }
  assert.throws(() => readyAudit().consume(native(true, 'unknown')), /UNKNOWN_NATIVE_TOOL/);
  const malformed = readyAudit(); malformed.consume(proposal('exec', { script: 'true' }));
  assert.throws(() => malformed.consume(native('true')), /INVALID_NATIVE_RESULT/);
  const active = readyAudit(), input = { script: 'true' };
  active.consume(proposal('exec', input)); active.claim(REVIEW_TOOLS[0], input); active.consume(native(true)); active.consume(result());
  active.stopClaims(); active.finalizeNativeRejections();
  assert.equal(active.state.proposed.get('call-1').terminalStatus, undefined);
  assert.throws(() => active.result(), /UNFINISHED_TOOL/);
  active.finish('call-1');
  assert.equal(active.state.proposed.get('call-1').terminalStatus, 'handler-finished');
  assert.equal(active.result().text, 'Report');
});

test('stopping a running handler drains it and never relabels its native error as unexecuted', async () => {
  const events = [], audit = readyAudit(events), input = { script: 'bounded-work' };
  audit.consume(proposal('exec', input));
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const bridge = createReviewTools({ audit, backend: { execute: async () => { entered(); return new Promise(resolve => { release = resolve; }); } },
    signal: new AbortController().signal, deadline: Date.now() + 60000, sdk: { tool: fakeTool } });
  const task = bridge.tools[0].handler(input);
  const rejected = assert.rejects(task, /RUN_STOPPED/);
  await started;
  audit.consume({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', is_error: true }] } });
  bridge.stop();
  let drained = false;
  const drain = bridge.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  release({ exitCode: 0 });
  await rejected; await drain;
  audit.finalizeNativeRejections(); audit.consume(result());
  assert.equal(audit.state.proposed.get('call-1').terminalStatus, undefined);
  assert.ok(!events.some(e => e.stage === 'native-rejected-unexecuted'));
  assert.throws(() => audit.result(), /UNFINISHED_TOOL/);
});

test('raw input versus Zod-stripped handler fingerprint still fails closed without backend execution', async () => {
  const audit = readyAudit(), raw = { script: 'true', unexpectedPermission: 'allow' };
  audit.consume(proposal('exec', raw));
  let calls = 0, fatal;
  const bridge = createReviewTools({ audit, backend: { async execute() { calls++; return { exitCode: 0 }; } },
    signal: new AbortController().signal, deadline: Date.now() + 60000, onFatal: e => { fatal = e; }, sdk: { tool: fakeTool } });
  const stripped = z.object(bridge.tools[0].inputSchema).parse(raw);
  assert.deepEqual(stripped, { script: 'true' });
  await assert.rejects(bridge.tools[0].handler(stripped), /CORRELATION_FAILED/);
  assert.equal(calls, 0);
  assert.match(fatal.message, /HANDLER_FAILED/);
  audit.consume({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', is_error: true }] } });
  audit.consume(result()); bridge.stop(); await bridge.drain(); audit.finalizeNativeRejections();
  assert.equal(audit.state.proposed.get('call-1').terminalStatus, undefined);
  assert.throws(() => audit.result(), /UNFINISHED_TOOL/);
});

test('SDK rejection followed by corrected execution completes only after final cleanup', async () => {
  const invalid = { path: 'a', content: 'x'.repeat(8193) }, corrected = { script: 'printf corrected' }, events = [];
  const fixture = sdkFixture([init(), proposal('write', invalid, 'rejected'),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'rejected', is_error: true, content: 'Input validation error' }] } },
    proposal('exec', corrected, 'executed'),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'executed', is_error: false }] } }, result()], {
      async during(message, state) { if (message.type === 'assistant' && message.message.content[0].id === 'executed') await state.server.tools[0].handler(corrected); },
    });
  let calls = 0;
  fixture.input.backend = { async execute() { calls++; return { exitCode: 0, executionId: 'only-execution' }; } };
  fixture.input.onEvent = e => events.push(e);
  assert.equal((await runClaudeWithSdk(fixture.input, fixture.sdk)).text, 'Report');
  assert.equal(calls, 1);
  const terminalIndex = events.findIndex(e => e.stage === 'native-rejected-unexecuted');
  assert.ok(terminalIndex > events.findIndex(e => e.stage === 'cleanup-verified'));
  assert.ok(!events.some(e => e.toolUseId === 'rejected' && e.stage.startsWith('handler-')));
  assert.equal(events.find(e => e.stage === 'handler-started').correlationMode, 'name-input');
});

test('serialized handlers never overlap backend operations', async () => {
  const audit = readyAudit();
  let active = 0, maximum = 0;
  const bridge = createReviewTools({ backend: { async execute() { maximum = Math.max(maximum, ++active); await new Promise(resolve => setImmediate(resolve)); active--; return { exitCode: 0 }; } }, audit,
    signal: new AbortController().signal, deadline: Date.now() + 60000, sdk: { tool: fakeTool } });
  audit.consume(proposal('exec', { script: 'first' }, 'first'));
  audit.consume(proposal('exec', { script: 'second' }, 'second'));
  await Promise.all([bridge.tools[0].handler({ script: 'first' }), bridge.tools[0].handler({ script: 'second' })]);
  assert.equal(maximum, 1);
});

test('managed spawn tombstones ambient environment and SDK process observes real lifecycle', async () => {
  const spec = managedSpawnSpec({ command: '/binary', args: ['--flag'], cwd: '/empty', env: { HOME: '/approved' }, signal: new AbortController().signal });
  assert.deepEqual(spec.argv, ['/binary', '--flag']);
  assert.equal(spec.env.HOME, '/approved');
  for (const key of Object.keys(process.env)) if (key !== 'HOME') assert.equal(spec.env[key], undefined);
  const handle = fakeHandle(), child = sdkProcess(handle);
  assert.equal(child.killed, false);
  assert.equal(child.kill('SIGTERM'), true);
  assert.equal(child.kill('SIGKILL'), false);
  await handle.done;
  assert.equal(child.exitCode, 0);
});

test('run consumes complete successful stream and awaits managed range cleanup', async () => {
  const { sdk, state, input } = sdkFixture();
  const response = await runClaudeWithSdk(input, sdk);
  assert.equal(response.text, 'Report');
  assert.deepEqual(response.models, [model]);
  assert.equal(state.calls, 1);
  assert.equal(state.closed, 1);
  assert.equal(state.handle.terminated, 1);
  assert.equal(state.handle.waited, 1);
  assert.equal(state.server.alwaysLoad, true);
});

test('run rejects model mismatch, invalid result, missing managed process and cleanup failure', async () => {
  for (const messages of [[init(), assistant(undefined, 'other')], [init(), assistant(), result({ is_error: true })], [init(), assistant()], [init(), assistant(), result(), result()]]) {
    const { sdk, state, input } = sdkFixture(messages);
    await assert.rejects(runClaudeWithSdk(input, sdk));
    assert.equal(state.handle.waited, 1);
  }
  const absent = sdkFixture(undefined, { spawnEnabled: false });
  await assert.rejects(runClaudeWithSdk(absent.input, absent.sdk), /MANAGED_PROCESS_REQUIRED/);
  const badCleanup = sdkFixture();
  badCleanup.state.handle.waitForExit = async () => false;
  await assert.rejects(runClaudeWithSdk(badCleanup.input, badCleanup.sdk), /TEARDOWN_FAILED/);
});

test('pre-abort never invokes SDK; timeout and cancellation close and reap the owned process', async () => {
  const controller = new AbortController(); controller.abort();
  const before = sdkFixture();
  await assert.rejects(runClaudeWithSdk({ ...before.input, signal: controller.signal }, before.sdk), /RUN_STOPPED/);
  assert.equal(before.state.calls, 0);
  for (const mode of ['timeout', 'cancel']) {
    const aborter = new AbortController();
    const fixture = sdkFixture();
    let unblock;
    const original = fixture.sdk.query;
    fixture.sdk.query = params => {
      const q = original(params);
      return { async *[Symbol.asyncIterator]() { yield init(); if (mode === 'cancel') aborter.abort(); await new Promise(resolve => { unblock = resolve; }); },
        close() { unblock?.(); q.close(); } };
    };
    await assert.rejects(runClaudeWithSdk({ ...fixture.input, signal: aborter.signal, timeoutMs: 100 }, fixture.sdk), /RUN_(TIMEOUT|CANCELLED)/);
    assert.equal(fixture.state.handle.waited, 1);
  }
});

test('failed init retains bounded safe diagnostics without account or plugin paths', () => {
  const events = [], audit = createAudit(model, e => events.push(e));
  const bad = { ...init(), plugins: [{ name: 'cloud-plugin', path: '/credential/private' }], apiKeySource: 'account-private',
    tools: [...REVIEW_TOOLS, ...Array.from({ length: 80 }, () => 'X'.repeat(500))] };
  assert.throws(() => audit.consume(bad));
  assert.equal(events[0].stage, 'init-observed');
  assert.equal(events[0].tools.length, 64);
  assert.equal(events[0].tools.at(-1).length, 128);
  assert.deepEqual(events[0].plugins, ['cloud-plugin']);
  assert.equal(events.at(-1).stage, 'policy-rejected');
  assert.ok(!JSON.stringify(events).includes('private'));
});

test('a result cannot hide an unexecuted proposed tool', () => {
  const audit = readyAudit();
  audit.consume(proposal('exec', { script: 'true' }));
  audit.consume(result());
  assert.throws(() => audit.result(), /UNFINISHED_TOOL/);
});

test('offline SDK tool round trip joins proposed, handler and native observations', async () => {
  const args = { script: 'printf evidence' }, events = [];
  const fixture = sdkFixture([init(), proposal('exec', args),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1' }] } }, assistant(), result()], {
    async during(message, state) { if (message.type === 'assistant' && message.message.content[0].type === 'tool_use') await state.server.tools[0].handler(args); },
  });
  fixture.input.backend = { execute: async () => ({ executionId: 'owned-exec', exitCode: 0, stdout: 'evidence', stderr: '', truncated: false }) };
  fixture.input.onEvent = event => events.push(event);
  assert.equal((await runClaudeWithSdk(fixture.input, fixture.sdk)).text, 'Report');
  assert.deepEqual(events.filter(e => e.toolUseId).map(e => e.stage), ['proposed', 'handler-started', 'handler-finished', 'native']);
});

test('raw SDK errors never enter runtime diagnostics or outward error text', async () => {
  const fixture = sdkFixture(), events = [];
  fixture.sdk.query = () => { throw Error('request prompt credential-secret'); };
  await assert.rejects(runClaudeWithSdk({ ...fixture.input, onEvent: e => events.push(e) }, fixture.sdk), error => error.message === 'CLAUDE_SDK_FAILED');
  assert.ok(!JSON.stringify(events).includes('credential-secret'));
});

test('known builtin registry labels do not authorize native Agent or Skill execution', () => {
  const audit = createAudit(model);
  audit.consume({ ...init(), skills: [...KNOWN_BUILTIN_METADATA.skills], agents: [...KNOWN_BUILTIN_METADATA.agents] });
  assert.deepEqual(audit.state.init.skills, ['doctor']);
  assert.deepEqual(audit.state.init.agents, ['Explore', 'general-purpose', 'Plan', 'statusline-setup']);
  assert.match(audit.state.init.registryPolicy, /native entry tools are denied/);
  for (const name of ['Agent', 'Task', 'Skill', 'doctor']) assert.throws(() => audit.consume(assistant([{ type: 'tool_use', id: name, name, input: {} }])), /UNKNOWN_TOOL/);
  for (const patch of [{ skills: ['doctor', 'custom'] }, { agents: ['Explore', 'custom'] }, { skills: ['doctor', 'doctor'] },
    { tools: [...REVIEW_TOOLS, 'Skill'] }, { tools: [...REVIEW_TOOLS, 'Agent'] }]) {
    assert.throws(() => createAudit(model).consume({ ...init(), ...patch }));
  }
});

test('process observations distinguish live, zombie-only, absent and unknown', () => {
  assert.equal(processGroupObservation(' 1 1 Ss\n 20 20 Z+\n 21 20 Z\n', 20).status, 'zombie-only');
  assert.equal(processGroupObservation('20 20 Z\n21 20 S\n', 20).status, 'running');
  assert.equal(processGroupObservation('1 1 S\n', 20).status, 'absent');
  assert.throws(() => processGroupObservation('unparseable-process-table', 20), /OBSERVATION_UNKNOWN/);
  assert.throws(() => processGroupObservation('', -1), /INVALID_PROCESS_GROUP/);
});

test('cleanup failure preserves primary and cleanup codes in error and event diagnostics', async () => {
  const fixture = sdkFixture([init(), assistant(undefined, 'other')]), events = [];
  fixture.state.handle.waitForExit = async () => false;
  await assert.rejects(runClaudeWithSdk({ ...fixture.input, onEvent: e => events.push(e) }, fixture.sdk), error => {
    assert.equal(error.primaryCode, 'CLAUDE_MODEL_MISMATCH');
    assert.deepEqual(error.cleanupCodes, ['CLAUDE_CLEANUP_UNVERIFIED']);
    assert.match(error.message, /primary=CLAUDE_MODEL_MISMATCH/);
    assert.match(error.message, /cleanup=CLAUDE_CLEANUP_UNVERIFIED/);
    return true;
  });
  assert.ok(events.some(e => e.stage === 'cleanup-error'));
  assert.ok(events.some(e => e.stage === 'run-failed' && e.primaryCode === 'CLAUDE_MODEL_MISMATCH'));
});

test('standalone cleanup observes a real parent and descendant process group', async t => {
  const controller = new AbortController();
  const code = `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','process.stdout.write("ready");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore']}); c.stdout.on('data',()=>process.stdout.write('ready')); setInterval(()=>{},1000);`;
  const handle = localManagedSpawn({ argv: [process.execPath, '-e', code], cwd: process.cwd(), env: claudeEnvironment(), signal: controller.signal });
  handle.stderr.resume(); handle.stdin.end();
  const deadline = AbortSignal.timeout(2500);
  try {
    await Promise.race([new Promise(resolve => handle.stdout.once('data', resolve)), handle.done.then(() => { throw Error('fixture exited before ready'); })]);
    handle.terminate();
    assert.equal(await handle.waitForExit(deadline), true);
    assert.equal(handle.observation.live, 0);
    t.diagnostic(JSON.stringify(handle.observation));
    await handle.done;
  } finally { handle.terminate(); }
});

test('standalone process adapter runs argv without shell and observes process-group exit', async () => {
  const controller = new AbortController();
  const handle = localManagedSpawn({ argv: [process.execPath, '-e', 'process.stdout.write(process.argv[1])', '$(not-a-command)'],
    cwd: process.cwd(), env: claudeEnvironment(), signal: controller.signal });
  let output = '';
  handle.stdout.on('data', bytes => { output += bytes; });
  handle.stderr.resume(); handle.stdin.end();
  const outcome = await handle.done;
  assert.equal(outcome.exitCode, 0);
  assert.equal(output, '$(not-a-command)');
  assert.equal(await handle.waitForExit(), true);
});
