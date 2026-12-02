import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const sidecarId = 'codex-message-bridge';
const home = path.join(os.homedir(), '.gemini');
const rootDefault = path.join(home, 'antigravity');
const dataDefault = path.join(rootDefault, 'sidecar_data', sidecarId, 'data');
const sidecarConfig = path.join(home, 'config', 'sidecars', sidecarId, 'sidecar.json');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ttl = 45000;
const run = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const idle = 'CASCADE_RUN_STATUS_IDLE';

function idOf(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('必须提供有效的完整会话 ID。');
  return id.toLowerCase();
}

function validBody(body) {
  if (typeof body !== 'string' || !body.trim() || body.includes('\0') || body.length > 10000) {
    throw new Error('消息必须有正文，至多 10000 字符，不得包含 NUL。');
  }
  return body;
}

export function agentApiArgs(id, body) {
  return ['agentapi', 'send-message', '--', idOf(id), `[来自 Codex 的转交]\n${validBody(body)}`];
}

export function codexQueueArgs(thread, body, { resume = true } = {}) {
  const args = ['queue', '--thread', idOf(thread), '--message', `[来自 Antigravity 的转交]\n${validBody(body)}`];
  if (resume) args.push('--resume');
  return args;
}

export function locateCodex(explicit, { env = process.env } = {}) {
  const exe = f => typeof f === 'string' && path.isAbsolute(f) && /\.exe$/i.test(f)
    && statSync(f, { throwIfNoEntry: false })?.isFile();
  const configured = explicit ?? env.CODEX_BIN?.trim();
  if (configured) {
    if (!exe(configured)) throw new Error('请用 --codex / CODEX_BIN 指定真实 Codex .exe 的绝对路径。');
    return configured;
  }
  // Do not search the current project or invoke npm's .cmd / .ps1 shims.
  for (const dir of (env.Path ?? env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir.replace(/^"|"$/g, ''), 'codex.exe');
    if (exe(candidate)) return candidate;
  }
  if (process.platform === 'win32') {
    const ps = env.SystemRoot
      ? path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    try {
      const cmd = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation';
      const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { encoding: 'utf8', shell: false, windowsHide: true, timeout: 8000 });
      for (const line of out.split(/\r?\n/)) {
        const location = line.trim();
        if (!location) continue;
        const candidate = path.join(location, 'app', 'resources', 'codex.exe');
        if (exe(candidate)) return candidate;
      }
    } catch { /* throw unified message below */ }
  }
  throw new Error('找不到 Codex 的 codex.exe；请安装 Codex，或通过 --codex / CODEX_BIN 指定路径。');
}

function visibleCodexText(payload) {
  const parts = Array.isArray(payload.content) ? payload.content : [];
  if (payload.role === 'assistant') {
    if (payload.status && payload.status !== 'completed') return '';
    if (payload.phase && !['commentary', 'final_answer'].includes(payload.phase)) return '';
    return parts.filter(part => part?.type === 'output_text' && typeof part.text === 'string')
      .map(part => part.text).join('').trim();
  }
  const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (!Array.isArray(kinds) || kinds.length !== parts.length) return '';
  let text = parts.filter((part, i) => kinds[i] === 'user.text' && part?.type === 'input_text'
    && typeof part.text === 'string').map(part => part.text).join('\n').trim();
  if (/^(?:# AGENTS\.md instructions\b|<environment_context\b|<user_shell_command\b|<external_[\w-]+\b|<send_user_message_question_reply\b)/i.test(text)) return '';
  if (/^(?:# Files mentioned by the user:|<in-app-browser-context\b)/i.test(text)) {
    text = text.split(/(?:^|\r?\n)## My request:\s*/u, 2)[1]?.trim() ?? '';
  }
  return text;
}

export function openBridge({ root, data, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), now = Date.now }) {
  const index = new DatabaseSync(path.join(root, 'conversation_summaries.db'), { readOnly: true, timeout: 2000 });
  let db;
  const catalog = `SELECT conversation_id id, title, status, last_modified_time modified,
    not_fully_idle busy FROM conversation_summaries s
    WHERE coalesce(killed,0)=0 AND coalesce(nesting_depth,0)=0
    AND NOT EXISTS (SELECT 1 FROM conversations_fts f WHERE f.conversation_id=s.conversation_id
      AND CAST(f.archived AS INTEGER)=1)`;
  const catalogOne = index.prepare(`${catalog} AND s.conversation_id=?`);
  const catalogAll = index.prepare(`${catalog} ORDER BY last_modified_time DESC`);
  try {
    mkdirSync(data, { recursive: true });
    db = new DatabaseSync(path.join(data, 'bridge.sqlite'), { timeout: 3000 });
    db.exec(`CREATE TABLE IF NOT EXISTS bindings (thread TEXT, target TEXT, PRIMARY KEY(thread,target));
      CREATE TABLE IF NOT EXISTS selection (thread TEXT PRIMARY KEY, target TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime (id INTEGER PRIMARY KEY CHECK (id=1), seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, thread TEXT NOT NULL, target TEXT NOT NULL,
        body TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, changed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_outbox (id TEXT PRIMARY KEY, source TEXT NOT NULL, thread TEXT NOT NULL,
        status TEXT NOT NULL, detail TEXT NOT NULL, created INTEGER NOT NULL, changed INTEGER NOT NULL);`);
  } catch (error) { db?.close(); index.close(); throw error; }
  const find = id => catalogOne.get(id);
  const selected = thread => db.prepare('SELECT target FROM selection WHERE thread=?').get(thread)?.target ?? null;
  const has = (thread, id) => !!db.prepare('SELECT 1 FROM bindings WHERE thread=? AND target=?').get(thread, id);
  const active = () => now() - (db.prepare('SELECT seen FROM runtime WHERE id=1').get()?.seen ?? -Infinity) < ttl;
  const setSelected = (thread, id) => db.prepare(`INSERT INTO selection VALUES (?,?)
    ON CONFLICT(thread) DO UPDATE SET target=excluded.target`).run(thread, id);
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const resolve = (thread, id) => {
    thread = idOf(thread);
    id = id == null ? selected(thread) : idOf(id);
    if (!id) throw new Error('未选 Antigravity 会话；先 list 再按你的选择 add / use。');
    if (!has(thread, id)) throw new Error('该 Antigravity 会话未绑定到本 Codex 对话。');
    const row = find(id);
    if (!row) throw new Error('该 Antigravity 会话已不可用或已归档。');
    return row;
  };
  const ready = row => row && row.status === idle && !Number(row.busy);
  const codexTitles = () => {
    const titles = new Map();
    const indexFile = path.join(codexHome, 'session_index.jsonl');
    if (!existsSync(indexFile)) return titles;
    try {
      for (const line of readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (typeof row?.id === 'string' && typeof row?.thread_name === 'string') {
            titles.set(row.id.toLowerCase(), row.thread_name);
          }
        } catch { /* skip malformed line */ }
      }
    } catch { /* ignore unreadable index */ }
    return titles;
  };
  const codexPendingCount = thread => {
    const queueDb = path.join(codexHome, 'queue_1.sqlite');
    if (!existsSync(queueDb)) return null;
    let qdb;
    try {
      qdb = new DatabaseSync(queueDb, { readOnly: true, timeout: 1500 });
      const row = qdb.prepare('SELECT count(*) AS n FROM queued_items WHERE thread_id=?').get(thread);
      return Number(row?.n ?? 0);
    } catch {
      return null;
    } finally {
      try { qdb?.close(); } catch {}
    }
  };
  const findLatestCodexRollout = thread => {
    const sessionsDir = path.join(codexHome, 'sessions');
    if (!existsSync(sessionsDir)) return null;
    const matches = [];
    const stack = [sessionsDir];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl') && entry.name.toLowerCase().includes(thread)) {
          try { matches.push({ full, mtimeMs: statSync(full).mtimeMs }); } catch {}
        }
      }
    }
    if (!matches.length) return null;
    matches.sort((x, y) => y.mtimeMs - x.mtimeMs || y.full.localeCompare(x.full));
    return matches[0].full;
  };
  const codexThreadExists = thread => codexTitles().has(thread) || findLatestCodexRollout(thread) !== null;
  const resolveCodex = (source, thread) => {
    source = idOf(source);
    if (!find(source)) throw new Error('Antigravity 源会话已归档或不可用。');
    if (thread != null) {
      thread = idOf(thread);
      if (!has(thread, source)) throw new Error('该 Codex 对话未绑定到当前 Antigravity 会话；请先用 add 建立绑定。');
      return { source, thread };
    }
    const rows = db.prepare('SELECT thread FROM bindings WHERE target=? ORDER BY rowid').all(source);
    if (!rows.length) throw new Error('当前 Antigravity 会话未绑定任何 Codex 对话；请先用 add 绑定。');
    if (rows.length > 1) throw new Error('当前 Antigravity 会话绑定了多个 Codex 对话；请用 --thread 指定目标。');
    return { source, thread: rows[0].thread };
  };
  return {
    close() { db.close(); index.close(); },
    list() { return catalogAll.all().filter(x => uuid.test(x.id)); },
    status(thread) {
      thread = idOf(thread);
      return { sidecar: active() ? 'running' : 'offline', selected: selected(thread),
        bindings: db.prepare('SELECT target FROM bindings WHERE thread=? ORDER BY rowid').all(thread)
          .map(({ target }) => find(target) ?? { id: target, status: 'unavailable' }) };
    },
    bind(thread, id) {
      thread = idOf(thread); id = idOf(id);
      return tx(() => {
        const row = find(id);
        if (!row) throw new Error('该 Antigravity 会话不可绑定。请从 list 选择现有会话。');
        db.prepare('INSERT OR IGNORE INTO bindings VALUES (?,?)').run(thread, id);
        if (!selected(thread)) setSelected(thread, id);
        return row;
      });
    },
    select(thread, id) {
      thread = idOf(thread); id = idOf(id);
      return tx(() => { const row = resolve(thread, id); setSelected(thread, id); return row; });
    },
    remove(thread, id) {
      thread = idOf(thread); id = idOf(id);
      return tx(() => {
        const result = db.prepare('DELETE FROM bindings WHERE thread=? AND target=?').run(thread, id);
        db.prepare('DELETE FROM selection WHERE thread=? AND target=?').run(thread, id);
        db.prepare(`UPDATE outbox SET status='cancelled',body='',changed=?
          WHERE thread=? AND target=? AND status='queued'`).run(now(), thread, id);
        return { removed: !!result.changes };
      });
    },
    read(thread, { id, after, limit = 8 } = {}) {
      const row = resolve(thread, id);
      if (after !== undefined && (!Number.isSafeInteger(after) || after < -1)) throw new Error('无效游标。');
      if (!Number.isInteger(limit) || limit < 1 || limit > 40) throw new Error('limit 必须是 1–40 的整数。');
      const log = path.join(root, 'brain', row.id, '.system_generated', 'logs', 'transcript.jsonl');
      let text;
      try {
        if (statSync(log).size > 64 * 1024 * 1024) throw new Error('对话记录超过本桥当前 64 MB 读取限制。');
        text = readFileSync(log, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') throw new Error('该会话尚无官方 transcript；不会改用截图或其它会话。');
        throw error;
      }
      const messages = [];
      // Antigravity may refresh this snapshot while a turn is in progress.
      // Never advance the cursor past an invalid row or unfinished visible step.
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let step;
        try { step = JSON.parse(line); } catch { break; }
        const role = step.type === 'USER_INPUT' ? 'user'
          : step.type === 'PLANNER_RESPONSE' ? 'assistant' : null;
        if (!role || !Number.isSafeInteger(step.step_index) || step.step_index <= (after ?? -1)) continue;
        if (['RUNNING', 'PENDING', 'IN_PROGRESS'].includes(step.status)) break;
        if (step.status !== 'DONE' || typeof step.content !== 'string' || !step.content.trim()) continue;
        messages.push({ step: step.step_index, role, text: step.content, time: step.created_at,
          truncated: Array.isArray(step.truncated_fields) && step.truncated_fields.includes('content') });
      }
      const result = after === undefined ? messages.slice(-limit) : messages.slice(0, limit);
      return { conversation: row, cursor: result.at(-1)?.step ?? after ?? -1, messages: result };
    },
    enqueue(thread, body, id) {
      thread = idOf(thread); body = validBody(body);
      return tx(() => {
        const row = resolve(thread, id);
        if (!active()) throw new Error('Antigravity 消息 Sidecar 未运行；未排队、未发送。');
        if (!ready(row)) throw new Error('目标会话当前不空闲；未排队、未发送。');
        if (db.prepare(`SELECT 1 FROM outbox WHERE target=? AND status IN ('queued','dispatching') AND changed>?`)
          .get(row.id, now() - ttl)) throw new Error('该会话已有在途消息；请先检查回执。');
        const request = randomUUID();
        db.prepare('INSERT INTO outbox VALUES (?,?,?,?,?,?,?)').run(request, thread, row.id, body, 'queued', now(), now());
        return { id: request, target: row.id, status: 'queued' };
      });
    },
    receipt(thread, request) {
      return db.prepare('SELECT id,target,status,changed FROM outbox WHERE thread=? AND id=?')
        .get(idOf(thread), idOf(request)) ?? null;
    },
    heartbeat() {
      db.prepare(`INSERT INTO runtime VALUES (1,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen
        WHERE runtime.seen < excluded.seen-10000`).run(now());
    },
    claim() {
      return tx(() => {
        db.prepare(`UPDATE outbox SET status='expired',body='',changed=? WHERE status='queued' AND created<=?`)
          .run(now(), now() - ttl);
        db.prepare(`UPDATE outbox SET status='uncertain',changed=? WHERE status='dispatching' AND changed<=?`)
          .run(now(), now() - ttl);
        if (!db.prepare(`SELECT 1 FROM outbox WHERE status='queued' LIMIT 1`).get()) return null;
        if (db.prepare(`SELECT 1 FROM outbox WHERE status='dispatching' LIMIT 1`).get()) return null;
        const item = db.prepare(`SELECT id,thread,target,body FROM outbox WHERE status='queued' ORDER BY created,rowid LIMIT 1`).get();
        if (!has(item.thread, item.target) || !ready(find(item.target))) {
          db.prepare(`UPDATE outbox SET status='cancelled',body='',changed=? WHERE id=?`).run(now(), item.id);
          return null;
        }
        db.prepare(`UPDATE outbox SET status='dispatching',body='',changed=? WHERE id=?`).run(now(), item.id);
        return item;
      });
    },
    finish(id, status) { db.prepare(`UPDATE outbox SET status=?,changed=? WHERE id=? AND status='dispatching'`).run(status, now(), id); },
    resolveCodex,
    codexStatus(source) {
      source = idOf(source);
      const titles = codexTitles();
      const rows = db.prepare('SELECT thread FROM bindings WHERE target=? ORDER BY rowid').all(source);
      return {
        source,
        bindings: rows.map(({ thread }) => ({
          thread,
          title: titles.get(thread) ?? null,
          exists: codexThreadExists(thread),
          pendingInQueue: codexPendingCount(thread)
        }))
      };
    },
    beginCodexSend(source, body, thread) {
      validBody(body);
      return tx(() => {
        const pair = resolveCodex(source, thread);
        if (!codexThreadExists(pair.thread)) throw new Error(`本机 Codex 中找不到线程 ${pair.thread}；未发送。`);
        db.prepare(`UPDATE codex_outbox SET status='uncertain',changed=? WHERE status='dispatching' AND changed<=?`)
          .run(now(), now() - ttl);
        if (db.prepare(`SELECT 1 FROM codex_outbox WHERE thread=? AND status='dispatching' AND changed>?`)
          .get(pair.thread, now() - ttl)) throw new Error('该 Codex 对话已有在途发送；请先检查回执。');
        const id = randomUUID();
        db.prepare(`INSERT INTO codex_outbox VALUES (?,?,?,'dispatching','',?,?)`)
          .run(id, pair.source, pair.thread, now(), now());
        return { id, source: pair.source, thread: pair.thread, status: 'dispatching' };
      });
    },
    finishCodexSend(id, status, detail = '') {
      const clean = String(detail ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500);
      db.prepare(`UPDATE codex_outbox SET status=?,detail=?,changed=? WHERE id=? AND status='dispatching'`)
        .run(status, clean, now(), id);
    },
    codexReceipt(source, request) {
      const row = db.prepare('SELECT id,source,thread,status,detail,created,changed FROM codex_outbox WHERE source=? AND id=?')
        .get(idOf(source), idOf(request));
      return row ? { ...row, pendingInQueue: codexPendingCount(row.thread) } : null;
    },
    readCodex(source, { thread, after, limit = 8 } = {}) {
      const pair = resolveCodex(source, thread);
      if (after !== undefined && (typeof after !== 'string' || !after.trim())) throw new Error('无效游标。');
      if (!Number.isInteger(limit) || limit < 1 || limit > 40) throw new Error('limit 必须是 1–40 的整数。');
      const rollout = findLatestCodexRollout(pair.thread);
      if (!rollout) throw new Error('该 Codex 对话尚无本地会话记录。');
      const size = statSync(rollout).size;
      const cursorMatch = after?.match(/^b:(\d+)$/);
      const cursorOffset = cursorMatch ? Number(cursorMatch[1]) : undefined;
      if (cursorOffset !== undefined && (!Number.isSafeInteger(cursorOffset) || cursorOffset > size)) {
        throw new Error('游标不适用于当前会话文件；请不带 --after 重新读取。');
      }
      const legacyAfter = cursorOffset === undefined ? after : undefined;
      const parseWindow = (start, length, align) => {
        const fd = openSync(rollout, 'r');
        const buf = Buffer.allocUnsafe(length + (align ? 1 : 0));
        let fill = 0;
        try {
          while (fill < buf.length) {
            const bytes = readSync(fd, buf, fill, buf.length - fill, start - Number(align) + fill);
            if (!bytes) break;
            fill += bytes;
          }
        } finally { closeSync(fd); }
        const raw = buf.subarray(0, fill);
        const list = [];
        let offset = align ? raw.indexOf(10) + 1 : 0;
        if (align && offset === 0) return { list, end: start };
        for (let nl; (nl = raw.indexOf(10, offset)) !== -1;) {
          const line = raw.toString('utf8', offset, nl);
          offset = nl + 1;
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj?.type !== 'response_item' || obj.payload?.type !== 'message') continue;
          const role = obj.payload.role;
          if (role !== 'user' && role !== 'assistant') continue;
          const text = visibleCodexText(obj.payload);
          if (!text) continue;
          const time = typeof obj.timestamp === 'string' ? obj.timestamp : '';
          list.push({ role, text, time, byteAfter: start - Number(align) + offset });
        }
        return { list, end: start - Number(align) + offset };
      };
      let window;
      if (cursorOffset !== undefined) {
        window = parseWindow(cursorOffset, Math.min(size - cursorOffset, 64 * 1024 * 1024), false);
      } else {
        for (const tailBytes of [4 * 1024 * 1024, 16 * 1024 * 1024, 64 * 1024 * 1024]) {
          const start = Math.max(0, size - tailBytes);
          window = parseWindow(start, size - start, start > 0);
          if (start === 0) break;
          if (legacyAfter === undefined ? window.list.length >= limit : window.list.some(m => m.time <= legacyAfter)) break;
        }
      }
      const messages = legacyAfter === undefined ? window.list : window.list.filter(m => m.time > legacyAfter);
      const result = after === undefined ? messages.slice(-limit) : messages.slice(0, limit);
      const next = result.at(-1)?.byteAfter ?? window.end;
      return {
        thread: pair.thread,
        title: codexTitles().get(pair.thread) ?? null,
        pendingInQueue: codexPendingCount(pair.thread),
        cursor: `b:${next}`,
        messages: result.map(({ byteAfter, ...message }) => message)
      };
    }
  };
}

export async function sendToCodex(bridge, { source, body, thread, resume = true }, transport) {
  const item = bridge.beginCodexSend(source, body, thread);
  try {
    const res = await transport(item.thread, body, { resume });
    const detail = res?.stderr?.trim() ? 'Codex 入队命令返回警告；请在 Codex 中检查会话是否已消费。' : '';
    bridge.finishCodexSend(item.id, 'queued_in_codex', detail);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      bridge.finishCodexSend(item.id, 'failed', 'Codex 可执行文件无法启动。');
    } else {
      bridge.finishCodexSend(item.id, 'uncertain', 'Codex 未确认入队；先查看原会话，不要自动重发。');
    }
  }
  return bridge.codexReceipt(item.source, item.id);
}

export async function serviceOnce(bridge, transport) {
  bridge.heartbeat();
  const item = bridge.claim();
  if (!item) return;
  let status = 'submitted';
  try { await transport(item.target, item.body); } catch { status = 'uncertain'; }
  bridge.finish(item.id, status);
}

function locateAgentApi(explicit) {
  const local = process.env.LOCALAPPDATA;
  const relative = path.join('resources', 'bin', 'language_server.exe');
  const possible = [explicit, local && path.join(local, 'Programs', 'antigravity', relative),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Antigravity', relative)];
  const found = possible.find(f => f && path.isAbsolute(f) && existsSync(f));
  if (!found) throw new Error('找不到 Antigravity 的 language_server.exe；register --agentapi 指定安装路径。');
  return found;
}

function register(explicit) {
  const binary = locateAgentApi(explicit);
  const manifest = { display_name: 'Codex 消息桥', description: '向明确绑定的 Antigravity 会话转交 Codex 消息。',
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', script, 'sidecar', '--agentapi', binary],
    restart_policy: 'always' };
  mkdirSync(path.dirname(sidecarConfig), { recursive: true });
  const sidecarText = JSON.stringify(manifest, null, 2) + '\n';
  if (existsSync(sidecarConfig) && readFileSync(sidecarConfig, 'utf8') === sidecarText) return { registered: sidecarConfig };
  if (existsSync(sidecarConfig)) throw new Error('Sidecar 同名配置已存在；未覆盖。');
  writeFileSync(sidecarConfig, sidecarText, { encoding: 'utf8', flag: 'wx' });
  return { registered: sidecarConfig, enabledByThisCommand: false };
}

function setEnabled(enable) {
  if (!existsSync(sidecarConfig)) throw new Error('先运行 register。');
  const file = path.join(home, 'config', 'config.json');
  const original = existsSync(file) ? readFileSync(file, 'utf8') : '{}';
  const config = JSON.parse(original.replace(/^\uFEFF/, ''));
  config.sidecars ??= {};
  const prev = config.sidecars[sidecarId];
  if (prev?.enabled === enable || (!enable && !prev)) return { enabled: enable, changed: false };
  config.sidecars[sidecarId] = { ...prev, enabled: enable };
  const pending = `${file}.codex-message-bridge-${randomUUID()}.tmp`;
  writeFileSync(pending, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  if ((existsSync(file) ? readFileSync(file, 'utf8') : '{}') !== original) {
    throw new Error('Antigravity 同时改了全局配置；未覆盖，稍后重试。');
  }
  renameSync(pending, file);
  return { enabled: enable, changed: true, note: '以 sidecar 心跳为准；未生效时正常重开 Antigravity。' };
}

const help = `用法：node bridge.mjs <命令>
  list | status | add <会话ID> | use <会话ID> | remove <会话ID>
  read [--target <绑定ID>] [--after <游标>] [--limit 8]
  send --text <正文> [--target <绑定ID>] | send --file <UTF-8正文文件>
  receipt <请求ID>
  codex-status [--from <Antigravity会话ID>]
  read-codex [--from <Antigravity会话ID>] [--thread <Codex会话ID>] [--after <游标>] [--limit 8]
  send-codex (--text <正文> | --file <UTF-8正文文件>) [--from <Antigravity会话ID>] [--thread <Codex会话ID>] [--codex <codex.exe>] [--no-resume]
  codex-receipt <请求ID> [--from <Antigravity会话ID>]
  register [--agentapi <安装文件>] | enable | disable
使用 CODEX_THREAD_ID / ANTIGRAVITY_CONVERSATION_ID 隔离；独立终端可传 --thread / --from。`;

function readMessageInput(values) {
  if ((values.text === undefined) === (values.file === undefined)) throw new Error('请仅指定 --text 或 --file 之一。');
  if (values.file !== undefined && statSync(values.file).size > 40000) throw new Error('正文文件过大。');
  return values.text ?? readFileSync(values.file, 'utf8').replace(/^\uFEFF/, '');
}

async function main(argv) {
  const [action, ...args] = argv;
  if (!action || ['-h', '--help', 'help'].includes(action)) { console.log(help); return; }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    thread: { type: 'string' }, target: { type: 'string' }, after: { type: 'string' },
    limit: { type: 'string' }, text: { type: 'string' }, file: { type: 'string' }, agentapi: { type: 'string' },
    from: { type: 'string' }, codex: { type: 'string' }, 'no-resume': { type: 'boolean' }
  } });
  const output = value => console.log(JSON.stringify(value, null, 2));
  if (action === 'register') return output(register(values.agentapi));
  if (action === 'enable' || action === 'disable') return output(setEnabled(action === 'enable'));
  if (action === 'sidecar') {
    const data = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    if (!data || path.resolve(data).toLowerCase() !== path.resolve(dataDefault).toLowerCase()) {
      throw new Error('只允许运行由 Antigravity 正式管理的 Codex 消息 Sidecar。');
    }
    const binary = locateAgentApi(values.agentapi);
    const runnerOptions = { shell: false, windowsHide: true, timeout: 18000, maxBuffer: 128 * 1024 };
    await run(binary, ['agentapi', 'send-message', '--help'], runnerOptions);
    const bridge = openBridge({ root: rootDefault, data });
    try {
      for (;;) {
        await serviceOnce(bridge, async (id, body) => {
          await run(binary, agentApiArgs(id, body), runnerOptions);
        });
        await delay(1000);
      }
    } finally { bridge.close(); }
  }
  const thread = values.thread ?? process.env.CODEX_THREAD_ID;
  const source = values.from ?? process.env.ANTIGRAVITY_CONVERSATION_ID;
  const bridge = openBridge({ root: rootDefault, data: dataDefault });
  try {
    switch (action) {
      case 'list': return output(bridge.list());
      case 'status': return output(bridge.status(thread));
      case 'add': return output(bridge.bind(thread, positionals[0]));
      case 'use': return output(bridge.select(thread, positionals[0]));
      case 'remove': return output(bridge.remove(thread, positionals[0]));
      case 'read': return output(bridge.read(thread, { id: values.target,
        after: values.after === undefined ? undefined : Number(values.after),
        limit: values.limit === undefined ? undefined : Number(values.limit) }));
      case 'send': {
        const media = readMessageInput(values);
        const queued = bridge.enqueue(thread, media, values.target);
        for (let i = 0; i < 45; i++) {
          const receipt = bridge.receipt(thread, queued.id);
          if (!['queued', 'dispatching'].includes(receipt.status)) return output(receipt);
          await delay(250);
        }
        return output(bridge.receipt(thread, queued.id));
      }
      case 'receipt': return output(bridge.receipt(thread, positionals[0]));
      case 'codex-status': return output(bridge.codexStatus(source));
      case 'read-codex': return output(bridge.readCodex(source, { thread: values.thread, after: values.after,
        limit: values.limit === undefined ? undefined : Number(values.limit) }));
      case 'send-codex': {
        const body = readMessageInput(values);
        const codexExe = locateCodex(values.codex);
        const runnerOptions = { shell: false, windowsHide: true, timeout: 30000, maxBuffer: 256 * 1024 };
        try {
          const { stdout } = await run(codexExe, ['queue', '--help'], { ...runnerOptions, timeout: 8000 });
          if (!/--thread\b/.test(stdout) || !/--message\b/.test(stdout) || (!values['no-resume'] && !/--resume\b/.test(stdout))) throw Error();
        } catch { throw new Error('此 Codex 版本未提供所需的 queue 参数；请更新 Codex 或指定兼容的 codex.exe。'); }
        return output(await sendToCodex(bridge, { source, body, thread: values.thread, resume: !values['no-resume'] },
          (targetThread, message, opts) => run(codexExe, codexQueueArgs(targetThread, message, opts), runnerOptions)));
      }
      case 'codex-receipt': return output(bridge.codexReceipt(source, positionals[0]));
      default: throw new Error(`未知命令：${action}`);
    }
  } finally { bridge.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(script).toLowerCase()) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
