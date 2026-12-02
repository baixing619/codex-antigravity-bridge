import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openBridge, serviceOnce, agentApiArgs, codexQueueArgs, sendToCodex } from './bridge.mjs';

const a = 'a1234567-1111-4222-8333-444455556666';
const b = 'b1234567-1111-4222-8333-444455556666';
const c = 'c1234567-1111-4222-8333-444455556666';
const first = '01234567-1111-4222-8333-444455556666';
const second = '11234567-1111-4222-8333-444455556666';
const missing = '21234567-1111-4222-8333-444455556666';
const now = 1800000000000;

function fixture(t) {
  const dir = path.join(import.meta.dirname, '.test-state');
  mkdirSync(dir, { recursive: true });
  const root = mkdtempSync(path.join(dir, 'fixture-'));
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT,
    status TEXT, last_modified_time TEXT, killed INTEGER, nesting_depth INTEGER, not_fully_idle INTEGER);
    CREATE TABLE conversations_fts (conversation_id TEXT, archived INTEGER);`);
  for (const [id, name] of [[a, '相同标题'], [b, '相同标题'], [c, '归档']]) {
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0, 0, 0)')
      .run(id, name, 'CASCADE_RUN_STATUS_IDLE', '2026-12-02');
    db.prepare('INSERT INTO conversations_fts VALUES (?, ?)').run(id, id === c ? 1 : 0);
  }
  db.close();
  const codexHome = path.join(root, 'codex-home');
  mkdirSync(path.join(codexHome, 'sessions', '2026', '12', '02'), { recursive: true });
  writeFileSync(path.join(codexHome, 'session_index.jsonl'), [
    JSON.stringify({ id: first, thread_name: '旧名' }),
    JSON.stringify({ id: first, thread_name: 'Primary example chat' }),
    JSON.stringify({ id: second, thread_name: '辅助线程' }),
    ''
  ].join('\n'));
  const qdb = new DatabaseSync(path.join(codexHome, 'queue_1.sqlite'));
  qdb.exec(`CREATE TABLE queued_items (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
    payload_json TEXT NOT NULL, queue_order INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);`);
  qdb.prepare('INSERT INTO queued_items VALUES (?, ?, ?, 1, 100, 100)').run('q1', first, '{}');
  qdb.close();
  const bridge = openBridge({ root, data: path.join(root, 'data'), codexHome, now: () => now });
  t.after(() => bridge.close());
  return { root, codexHome, bridge };
}

test('first link is explicit, multiple links are isolated per Codex chat, archive is excluded', t => {
  const { bridge } = fixture(t);
  assert.deepEqual(bridge.list().map(x => x.id).sort(), [a, b]);
  assert.equal(bridge.status(first).selected, null);
  assert.throws(() => bridge.bind(first, c), /不可绑定/);
  bridge.bind(first, a);
  bridge.bind(first, b);
  assert.equal(bridge.status(first).selected, a);
  assert.throws(() => bridge.select(second, a), /未绑定/);
  bridge.select(first, b);
  bridge.remove(first, b);
  assert.equal(bridge.status(first).selected, null);
  assert.deepEqual(bridge.status(first).bindings.map(x => x.id), [a]);
});

test('read returns only selected chat visible messages and incremental cursor', t => {
  const { bridge, root } = fixture(t);
  const folder = path.join(root, 'brain', a, '.system_generated', 'logs');
  mkdirSync(folder, { recursive: true });
  const f = path.join(folder, 'transcript.jsonl');
  const step = (step_index, type, source, content, rest = {}) =>
    JSON.stringify({ step_index, type, source, status: 'DONE', content, ...rest });
  writeFileSync(f, [step(1, 'USER_INPUT', 'USER_EXPLICIT', '你好'),
    step(2, 'SYSTEM_MESSAGE', 'SYSTEM', '不要展示此项'),
    step(3, 'PLANNER_RESPONSE', 'MODEL', '', { thinking: '不要展示思考' }),
    step(4, 'PLANNER_RESPONSE', 'MODEL', '你好，收到', { truncated_fields: ['content'] }),
    step(5, 'GENERIC', 'TOOL', '不要展示工具输出'), ''].join('\n'));
  bridge.bind(first, a);
  assert.throws(() => bridge.read(second), /未选/);
  const r = bridge.read(first);
  assert.deepEqual(r.messages.map(x => [x.role, x.text, x.truncated]), [
    ['user', '你好', false], ['assistant', '你好，收到', true]]);
  assert.equal(r.cursor, 4);
  assert.deepEqual(bridge.read(first, { after: r.cursor }).messages, []);
});

test('outbox requires a live sidecar; one explicit send never crosses bindings or repeats', async t => {
  const { bridge } = fixture(t);
  const sent = [];
  const transport = async (id, body) => { sent.push([id, body]); };
  bridge.bind(first, a);
  assert.throws(() => bridge.enqueue(first, '中文测试'), /未运行/);
  await serviceOnce(bridge, transport);
  const r = bridge.enqueue(first, '中文测试');
  await serviceOnce(bridge, transport);
  await serviceOnce(bridge, transport);
  assert.deepEqual(sent, [[a, '中文测试']]);
  assert.equal(bridge.receipt(first, r.id).status, 'submitted');
  assert.equal(bridge.receipt(second, r.id), null);
  bridge.bind(first, b);
  const pending = bridge.enqueue(first, '不应发送', b);
  bridge.remove(first, b);
  await serviceOnce(bridge, transport);
  assert.equal(bridge.receipt(first, pending.id).status, 'cancelled');
  assert.equal(sent.length, 1);
});

test('a transport error gives an uncertain receipt and cannot replay', async t => {
  const { bridge } = fixture(t);
  bridge.bind(first, a);
  let attempts = 0;
  const transport = async () => { attempts++; throw new Error('simulated transport error'); };
  await serviceOnce(bridge, transport);
  const queued = bridge.enqueue(first, '可能已交付');
  await serviceOnce(bridge, transport);
  await serviceOnce(bridge, transport);
  assert.equal(bridge.receipt(first, queued.id).status, 'uncertain');
  assert.equal(attempts, 1);
});

test('native command keeps quotes, newlines and flag-like text in one message argument', () => {
  const body = '--help\n"你好" & | %PATH%';
  const args = agentApiArgs(a, body);
  assert.deepEqual(args, ['agentapi', 'send-message', '--', a, '[来自 Codex 的转交]\n--help\n"你好" & | %PATH%']);
});

test('codexQueueArgs keeps quotes, newlines, flag-like text and toggles --resume', () => {
  const body = '--help\n"你好" & | %PATH%';
  assert.deepEqual(codexQueueArgs(first, body), [
    'queue', '--thread', first, '--message', '[来自 Antigravity 的转交]\n--help\n"你好" & | %PATH%', '--resume'
  ]);
  assert.deepEqual(codexQueueArgs(first, body, { resume: false }), [
    'queue', '--thread', first, '--message', '[来自 Antigravity 的转交]\n--help\n"你好" & | %PATH%'
  ]);
});

test('sendToCodex enforces explicit binding, single-vs-multi target selection, and existing Codex thread', async t => {
  const { bridge } = fixture(t);
  const noop = async () => ({ stdout: 'ok', stderr: '' });
  await assert.rejects(() => sendToCodex(bridge, { source: a, body: 'hi' }, noop), /未绑定任何/);
  bridge.bind(first, a);
  const auto = await sendToCodex(bridge, { source: a, body: '自动选中' }, noop);
  assert.equal(auto.thread, first);
  bridge.bind(second, a);
  await assert.rejects(() => sendToCodex(bridge, { source: a, body: '需指定' }, noop), /绑定了多个/);
  const explicit = await sendToCodex(bridge, { source: a, thread: second, body: '显式' }, noop);
  assert.equal(explicit.thread, second);
  bridge.bind(missing, a);
  await assert.rejects(() => sendToCodex(bridge, { source: a, thread: missing, body: '不存在' }, noop), /找不到线程/);
});

test('sendToCodex records queued_in_codex receipt, isolates by source, and blocks concurrent dispatch', async t => {
  const { bridge } = fixture(t);
  bridge.bind(first, a);
  bridge.bind(first, b);
  const calls = [];
  const receipt = await sendToCodex(bridge, { source: a, body: '测试任务' }, async (thread, body, opts) => {
    calls.push([thread, body, opts]);
    return { stdout: 'queued', stderr: 'warning: daemon offline' };
  });
  assert.deepEqual(calls, [[first, '测试任务', { resume: true }]]);
  assert.equal(receipt.status, 'queued_in_codex');
  assert.equal(receipt.thread, first);
  assert.equal(receipt.pendingInQueue, 1);
  assert.doesNotMatch(receipt.detail, /daemon offline/);
  assert.equal(bridge.codexReceipt(b, receipt.id), null);

  let release;
  const inflight = sendToCodex(bridge, { source: a, body: '第一条' }, () => new Promise(r => { release = r; }));
  await assert.rejects(() => sendToCodex(bridge, { source: a, body: '并发' }, async () => {}), /已有在途发送/);
  release({ stdout: 'done' });
  await inflight;
});

test('sendToCodex maps ENOENT to failed and other errors to uncertain without replaying', async t => {
  const { bridge } = fixture(t);
  bridge.bind(first, a);
  let attempts = 0;
  const failed = await sendToCodex(bridge, { source: a, body: '无可执行文件' }, async () => {
    attempts++;
    throw Object.assign(new Error('spawn codex.exe ENOENT'), { code: 'ENOENT' });
  });
  assert.equal(failed.status, 'failed');
  assert.equal(attempts, 1);

  const uncertain = await sendToCodex(bridge, { source: a, body: '未知异常' }, async () => {
    attempts++;
    throw Object.assign(new Error('timeout with private message'), { stderr: 'private message' });
  });
  assert.equal(uncertain.status, 'uncertain');
  assert.doesNotMatch(uncertain.detail, /private message/);
  assert.equal(attempts, 2);
});

test('readCodex tails rollout log, skips environment_context, supports after cursor and reports status', t => {
  const { bridge, codexHome } = fixture(t);
  bridge.bind(first, a);
  const rollout = path.join(codexHome, 'sessions', '2026', '12', '02', `rollout-2026-12-02-${first}.jsonl`);
  const msg = (timestamp, role, text, origin = role === 'user' ? 'user.text' : 'assistant.text') => JSON.stringify({
    timestamp,
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: [origin] } }
  });
  writeFileSync(rollout, [
    msg('2026-12-02T01:00:00Z', 'user', '<environment_context>private workspace</environment_context>', 'environments.environment_context'),
    msg('2026-12-02T01:00:00Z', 'user', 'not visibly authored by the user', 'additional_content.desktop_snapshot'),
    msg('2026-12-02T01:00:00Z', 'user', '# AGENTS.md instructions\n<INSTRUCTIONS>private repo rules</INSTRUCTIONS>'),
    msg('2026-12-02T01:00:00Z', 'user', '<in-app-browser-context source="ambient-ui-state">private URL</in-app-browser-context>'),
    msg('2026-12-02T01:00:01Z', 'user', '<in-app-browser-context source="ambient-ui-state">private URL</in-app-browser-context>\n## My request:\n带上下文的正文'),
    msg('2026-12-02T01:00:01Z', 'user', '第一句指令'),
    JSON.stringify({ timestamp: '2026-12-02T01:00:02Z', type: 'event_msg', payload: { type: 'agent_reasoning' } }),
    msg('2026-12-02T01:00:03Z', 'assistant', '收到，开始核查'),
    msg('2026-12-02T01:00:04Z', 'assistant', ''),
    ''
  ].join('\n'));
  const status = bridge.codexStatus(a);
  assert.deepEqual(status, {
    source: a,
    bindings: [{ thread: first, title: 'Primary example chat', exists: true, pendingInQueue: 1 }]
  });
  const read1 = bridge.readCodex(a);
  assert.equal(read1.title, 'Primary example chat');
  assert.equal(read1.pendingInQueue, 1);
  assert.deepEqual(read1.messages, [
    { role: 'user', text: '带上下文的正文', time: '2026-12-02T01:00:01Z' },
    { role: 'user', text: '第一句指令', time: '2026-12-02T01:00:01Z' },
    { role: 'assistant', text: '收到，开始核查', time: '2026-12-02T01:00:03Z' }
  ]);
  assert.match(read1.cursor, /^b:\d+$/);
  const read2 = bridge.readCodex(a, { after: '2026-12-02T01:00:01Z' });
  assert.deepEqual(read2.messages, [{ role: 'assistant', text: '收到，开始核查', time: '2026-12-02T01:00:03Z' }]);
  assert.deepEqual(bridge.readCodex(a, { after: read1.cursor }).messages, []);
  const firstPage = bridge.readCodex(a, { after: '2026-12-02T01:00:00Z', limit: 1 });
  assert.equal(firstPage.messages[0].text, '带上下文的正文');
  assert.deepEqual(bridge.readCodex(a, { after: firstPage.cursor, limit: 1 }).messages,
    [{ role: 'user', text: '第一句指令', time: '2026-12-02T01:00:01Z' }]);

  // Append a >4MB non-message record (like a compacted snapshot) to verify tail window expansion.
  writeFileSync(rollout, JSON.stringify({ timestamp: '2026-12-02T01:00:05Z', type: 'compacted', payload: 'x'.repeat(4_500_000) }) + '\n', { flag: 'a' });
  assert.equal(bridge.readCodex(a, { limit: 2 }).messages.length, 2);
});

test('reverse dispatch stops when the bound Antigravity source is archived', async t => {
  const { bridge, root } = fixture(t);
  bridge.bind(first, a);
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  db.prepare('UPDATE conversations_fts SET archived=1 WHERE conversation_id=?').run(a);
  db.close();
  let delivered = false;
  await assert.rejects(() => sendToCodex(bridge, { source: a, body: 'should not send' }, async () => {
    delivered = true;
  }), /已归档/);
  assert.equal(delivered, false);
});
