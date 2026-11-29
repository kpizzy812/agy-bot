#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn, execSync } from 'node:child_process';
import { createAgentRegistry, SEARCH_PATH } from './agents.mjs';
import { gatewayCall, handleGatewayResponse } from './worker-transport.mjs';
import { worktreeList, branchName, localBranches, registeredWorktree, selectBranch } from './git-workspaces.mjs';
import {
  listExternalAgyChats,
  loadTranscript,
  appendLocalTranscript,
  renderHistoryPage,
  renderHistoryMarkdown,
} from './history.mjs';

const BOT_DIR = path.dirname(new URL(import.meta.url).pathname);
const WORKER_MODE = process.env.AGY_WORKER_MODE === '1';
const ADMIN_MODE = WORKER_MODE && process.env.AGY_ADMIN_MODE === '1' && process.getuid?.() === 0;
const HOME = process.env.HOME || '/root';
const DATA_DIR = ADMIN_MODE ? process.env.AGY_BOT_DATA_DIR :
  WORKER_MODE ? path.join(HOME, '.local', 'share', 'agy-bot') : path.join(BOT_DIR, 'data');
const TMP_DIR = WORKER_MODE ? path.join(DATA_DIR, 'tmp') : path.join(BOT_DIR, 'tmp');
if (ADMIN_MODE && (!DATA_DIR || !path.isAbsolute(DATA_DIR) || !path.isAbsolute(process.env.AGY_ADMIN_ENV_FILE || ''))) {
  throw new Error('Admin worker requires absolute data and env paths');
}
const STATE_PATH = path.join(DATA_DIR, 'state.json');

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });

function loadEnv(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    env[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return env;
}

// Only the trusted root admin worker may reuse the personal bot's credentials.
const personalEnv = ADMIN_MODE ? loadEnv(process.env.AGY_ADMIN_ENV_FILE) :
  WORKER_MODE ? {} : loadEnv(path.join(BOT_DIR, '.env'));
const ENV = { ...personalEnv, ...process.env };

// Env passed to spawned agent CLIs. Forwards the Claude Code subscription token from .env;
// when it is set, ANTHROPIC_API_KEY is dropped so the subscription (not API billing) is used.
function agentEnv(extra = {}) {
  const e = { ...process.env, HOME, PATH: SEARCH_PATH, LANG: 'en_US.UTF-8', ...extra };
  delete e.BOT_TOKEN;
  delete e.OWNER_ID;
  let ccSwitchRoute = false;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8'));
    const baseUrl = new URL(settings.env?.ANTHROPIC_BASE_URL);
    ccSwitchRoute = ['127.0.0.1', 'localhost'].includes(baseUrl.hostname);
  } catch {}
  if (ccSwitchRoute) {
    delete e.CLAUDE_CODE_OAUTH_TOKEN;
    delete e.ANTHROPIC_API_KEY;
    delete e.ANTHROPIC_AUTH_TOKEN;
    delete e.ANTHROPIC_BASE_URL;
  } else if (ENV.CLAUDE_CODE_OAUTH_TOKEN) {
    e.CLAUDE_CODE_OAUTH_TOKEN = ENV.CLAUDE_CODE_OAUTH_TOKEN;
    delete e.ANTHROPIC_API_KEY;
  }
  return e;
}
const BOT_TOKEN = ENV.BOT_TOKEN;
const OWNER_ID = Number(ENV.OWNER_ID);
const PROJECTS_DIR = ENV.PROJECTS_DIR || path.join(HOME, 'projects');
const DEFAULT_AGENT = ENV.DEFAULT_AGENT || 'agy';

if ((!BOT_TOKEN && !WORKER_MODE) || !OWNER_ID) {
  console.error('Missing BOT_TOKEN or OWNER_ID in .env');
  process.exit(1);
}

const registry = createAgentRegistry(ENV, BOT_DIR);
const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
const FILE_BASE = `https://api.telegram.org/file/bot${BOT_TOKEN}`;
const AGENT_FILE_SOCKET = WORKER_MODE ? path.join(DATA_DIR, 'agent-files.sock') : '/tmp/agy-agent-files.sock';
const agentFileRoutes = new Map();

function sendAgentFiles(chatId, threadId, files) {
  return (async () => {
    const results = [];
    for (const file of files) {
      const bytes = fs.readFileSync(file.path);
      const isImage = /\.(png|jpe?g|webp)$/i.test(file.path) && bytes.length <= 9 * 1024 * 1024;
      const method = isImage ? 'sendPhoto' : 'sendDocument';
      const form = new FormData();
      form.append('chat_id', String(chatId));
      if (isTopicCtx(threadId)) form.append('message_thread_id', String(threadId));
      if (file.caption) form.append('caption', file.caption.slice(0, 900));
      form.append(isImage ? 'photo' : 'document', new Blob([bytes], { type: isImage ? 'image/*' : 'application/octet-stream' }), path.basename(file.path));
      const data = WORKER_MODE
        ? await gatewayCall(method, { chat_id: chatId, message_thread_id: threadId || undefined,
          caption: file.caption?.slice(0, 900), filename: path.basename(file.path), bytes: bytes.toString('base64') })
        : await (await fetch(`${API_BASE}/${method}`, { method: 'POST', body: form })).json();
      if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description || 'unknown error'}`);
      results.push(path.basename(file.path));
    }
    return results;
  })();
}

function startAgentFileSocket() {
  try { fs.rmSync(AGENT_FILE_SOCKET, { force: true }); } catch {}
  const server = net.createServer((conn) => {
    let raw = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 20000) { conn.end(JSON.stringify({ ok: false, error: 'Request too large.' })); }
    });
    conn.on('end', async () => {
      try {
        const req = JSON.parse(raw);
        const supplied = Buffer.from(String(req.token || ''));
        const route = agentFileRoutes.get(String(req.token || ''));
        if (!route || supplied.length !== route.token.length || !timingSafeEqual(supplied, Buffer.from(route.token))) throw new Error('No active Telegram route for this agent task.');
        if (!Array.isArray(req.files) || req.files.length < 1 || req.files.length > 10) throw new Error('Send between 1 and 10 files per call.');
        const safe = req.files.map((f) => {
          if (!f || typeof f.path !== 'string' || !path.isAbsolute(f.path)) throw new Error('Each file path must be absolute.');
          const resolved = fs.realpathSync(f.path);
          if (resolved !== PROJECTS_DIR && !resolved.startsWith(PROJECTS_DIR + path.sep)) throw new Error('Files must stay under PROJECTS_DIR.');
          const st = fs.statSync(resolved);
          if (!st.isFile() || st.size < 1 || st.size > 45 * 1024 * 1024) throw new Error('Each file must be a non-empty regular file smaller than 45 MB.');
          return { path: resolved, caption: typeof f.caption === 'string' ? f.caption : '' };
        });
        const names = await sendAgentFiles(route.chatId, route.threadId, safe);
        conn.end(JSON.stringify({ ok: true, sent: names }));
      } catch (err) { conn.end(JSON.stringify({ ok: false, error: String(err?.message || err) })); }
    });
  });
  server.on('error', (err) => console.error('Agent file socket error:', err.message));
  server.listen(AGENT_FILE_SOCKET, () => fs.chmodSync(AGENT_FILE_SOCKET, 0o600));
}
startAgentFileSocket();

function defaultProjectKey() {
  const requested = ENV.DEFAULT_PROJECT;
  return requested && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/.test(requested) &&
    fs.existsSync(path.join(PROJECTS_DIR, requested)) ? requested : '_root';
}

function defaultState() {
  return {
    currentProject: defaultProjectKey(),
    currentAgent: DEFAULT_AGENT,
    models: {},
    efforts: {},
    conversations: {},
    history: {},
    contexts: {},
    msgRoutes: {},
    usage: { byConv: {}, byDay: {} },
    tmuxNotify: true,
    pendingAction: {},
    workspaceDirs: {},
  };
}

function migrateState(parsed) {
  const next = { ...defaultState(), ...parsed };
  const newConvs = {};
  for (const [k, v] of Object.entries(next.conversations || {})) {
    newConvs[k.includes(':') ? k : `${k}:agy`] = v;
  }
  next.conversations = newConvs;

  const newHist = {};
  for (const [k, v] of Object.entries(next.history || {})) {
    newHist[k.includes(':') ? k : `${k}:agy`] = v;
  }
  next.history = newHist;
  if (!next.models) next.models = {};
  if (!next.efforts) next.efforts = {};
  if (!next.contexts) next.contexts = {};
  if (!next.msgRoutes) next.msgRoutes = {};
  if (!next.pendingAction) next.pendingAction = {};
  if (!next.workspaceDirs) next.workspaceDirs = {};
  if (!next.usage) next.usage = { byConv: {}, byDay: {} };
  if (!next.usage.byConv) next.usage.byConv = {};
  if (!next.usage.byDay) next.usage.byDay = {};
  return next;
}

function loadState() {
  try {
    return migrateState(JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')));
  } catch {
    return defaultState();
  }
}

function saveState(s) {
  const tmp = STATE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_PATH);
}

let state = loadState();
saveState(state);

// --- Context & Topic helpers ---
function getThreadId(msg) {
  if (!msg) return 0;
  if (msg.is_topic_message && msg.message_thread_id && msg.message_thread_id > 1) {
    return msg.message_thread_id;
  }
  return 0;
}

function makeCtxKey(chatId, threadId) {
  return `${chatId}:${threadId || 0}`;
}

function isTopicCtx(threadId) {
  return Boolean(threadId && threadId > 1);
}

function getCtx(chatId, threadId) {
  const key = makeCtxKey(chatId, threadId);
  if (isTopicCtx(threadId)) {
    if (!state.contexts[key]) {
      state.contexts[key] = {
        chatId,
        threadId,
        projectKey: defaultProjectKey(),
        agentId: DEFAULT_AGENT,
        convId: null,
        models: {},
        efforts: {},
      };
      saveState(state);
    }
    const c = state.contexts[key];
    if (!c.models) c.models = {};
    if (!c.efforts) c.efforts = {};
    return { key, isTopic: true, chatId, threadId, ...c, raw: c };
  }
  // DM or General topic uses global default context
  const projectKey = state.currentProject || defaultProjectKey();
  const agentId = state.currentAgent || DEFAULT_AGENT;
  const sk = `${projectKey}:${agentId}`;
  return {
    key,
    isTopic: false,
    chatId,
    threadId: 0,
    projectKey,
    agentId,
    convId: state.conversations[sk] || null,
    models: state.models,
    efforts: state.efforts,
    raw: null,
  };
}

function getCtxWorkdir(ctx) {
  const base = getProjectDir(ctx.projectKey);
  const saved = ctx.isTopic ? ctx.raw.workdir : state.workspaceDirs[`${ctx.key}:${ctx.projectKey}`];
  return registeredWorktree(base, saved) || base;
}

function setCtxWorkdir(ctx, dir) {
  const resolved = registeredWorktree(getProjectDir(ctx.projectKey), dir);
  if (!resolved) throw new Error('Папка не зарегистрирована как worktree проекта.');
  if (ctx.isTopic) ctx.raw.workdir = resolved;
  else state.workspaceDirs[`${ctx.key}:${ctx.projectKey}`] = resolved;
  saveState(state);
}

function workspaceMenuPayload(ctx) {
  const base = getProjectDir(ctx.projectKey);
  const trees = worktreeList(base).slice(0, 20);
  if (!trees.length) return { text: '🌿 Это не Git-репозиторий.', reply_markup: { inline_keyboard: [[{ text: '⬅️ Меню', callback_data: 'menu' }]] } };
  const selected = getCtxWorkdir(ctx);
  const branches = localBranches(base).filter((name) => !trees.some((tree) => tree.branch === name)).slice(0, 20);
  const rows = trees.map((tree, i) => [{ text: `${tree.dir === selected ? '✅' : '🌿'} ${tree.branch.slice(0, 45)}`, callback_data: `ws:${i}` }]);
  branches.forEach((name, i) => rows.push([{ text: `↗️ ${name.slice(0, 45)} (создать worktree)`, callback_data: `wsbranch:${i}` }]));
  rows.push([{ text: '➕ Новая ветка + worktree', callback_data: 'ws_new' }]);
  rows.push([{ text: '⬅️ Меню', callback_data: 'menu' }]);
  return {
    text: `🌿 <b>Ветка и рабочая папка</b> · ${escapeHtml(getProjectLabel(ctx.projectKey))}
Сейчас: <code>${escapeHtml(branchName(selected))}</code>
Папка: <code>${escapeHtml(selected)}</code>

Выбор влияет на новые задачи. Уже запущенные агенты продолжают работать в своих папках.`,
    reply_markup: { inline_keyboard: rows },
  };
}

function setCtxProject(ctx, projectKey) {
  if (ctx.isTopic) {
    ctx.raw.projectKey = projectKey;
    ctx.raw.convId = null;
    ctx.raw.workdir = null;
  } else {
    state.currentProject = projectKey;
  }
  saveState(state);
}

function setCtxAgent(ctx, agentId) {
  if (ctx.isTopic) {
    ctx.raw.agentId = agentId;
    ctx.raw.convId = null;
  } else {
    state.currentAgent = agentId;
  }
  saveState(state);
}

function setCtxConv(ctx, convId) {
  if (ctx.isTopic) {
    ctx.raw.convId = convId || null;
  } else {
    const sk = `${ctx.projectKey}:${ctx.agentId}`;
    if (convId) state.conversations[sk] = convId;
    else delete state.conversations[sk];
  }
  saveState(state);
}

function setCtxModel(ctx, agentId, modelId) {
  const bag = ctx.isTopic ? ctx.raw.models : state.models;
  if (modelId) bag[agentId] = modelId;
  else delete bag[agentId];
  saveState(state);
}

function setCtxEffort(ctx, agentId, level) {
  const bag = ctx.isTopic ? ctx.raw.efforts : state.efforts;
  if (level) bag[agentId] = level;
  else delete bag[agentId];
  saveState(state);
}

function getJobKey(ctx) {
  const workdir = getCtxWorkdir(ctx);
  if (ctx.isTopic) return `topic:${ctx.chatId}:${ctx.threadId}:${workdir}`;
  return `dm:${ctx.chatId}:${ctx.projectKey}:${ctx.agentId}:${workdir}`;
}

function listProjects() {
  try {
    return fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function getProjectDir(projectKey) {
  if (!projectKey || projectKey === '_root') return PROJECTS_DIR;
  const full = path.join(PROJECTS_DIR, projectKey);
  return fs.existsSync(full) ? full : PROJECTS_DIR;
}

function getProjectLabel(projectKey) {
  return !projectKey || projectKey === '_root' ? 'Общий (projects)' : projectKey;
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function threadExtra(threadId) {
  return isTopicCtx(threadId) ? { message_thread_id: threadId } : {};
}

async function tg(method, body = {}) {
  if (WORKER_MODE) {
    const data = await gatewayCall(method, body);
    if (!data.ok) {
      const err = new Error(`TG ${method} failed: ${data.description || 'unknown error'}`);
      err.tgData = data;
      throw err;
    }
    return data.result;
  }
  const res = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`TG ${method} failed: ${data.description || res.status}`);
    err.tgData = data;
    throw err;
  }
  return data.result;
}

async function tgSend(chatId, threadId, text, extra = {}) {
  return tg('sendMessage', {
    chat_id: chatId,
    ...threadExtra(threadId),
    text,
    ...extra,
  });
}

async function tgSendDocument(chatId, threadId, filename, content, caption = '') {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (isTopicCtx(threadId)) form.append('message_thread_id', String(threadId));
  if (caption) form.append('caption', caption.slice(0, 1000));
  form.append('document', new Blob([content], { type: 'text/plain;charset=utf-8' }), filename);
  const data = WORKER_MODE
    ? await gatewayCall('sendDocument', { chat_id: chatId, message_thread_id: threadId || undefined,
      caption: caption.slice(0, 1000), filename, bytes: Buffer.from(content).toString('base64') })
    : await (await fetch(`${API_BASE}/sendDocument`, { method: 'POST', body: form })).json();
  if (!data.ok) throw new Error(`TG sendDocument failed: ${data.description || res.status}`);
  return data.result;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatMarkdownToHtml(md) {
  const codeBlocks = [];
  let text = md.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000CODEBLOCK${idx}\u0000`;
  });

  const inlineCodes = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000INLINE${idx}\u0000`;
  });

  text = escapeHtml(text);

  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return `<a href="${url}">${label}</a>`;
    }
    return `<code>${label}</code>`;
  });

  text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');

  text = text.replace(/\u0000INLINE(\d+)\u0000/g, (_, i) => inlineCodes[Number(i)]);
  text = text.replace(/\u0000CODEBLOCK(\d+)\u0000/g, (_, i) => codeBlocks[Number(i)]);
  return text;
}

function splitText(text, maxLen = 3600) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.4) cut = maxLen;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function sendFormatted(chatId, threadId, rawText, replyMarkup = undefined, replyToMsgId = null) {
  const chunks = splitText(rawText.trim() || '(пустой ответ)', 3600);
  const sentIds = [];
  for (let i = 0; i < chunks.length; i++) {
    const isFirst = i === 0;
    const isLast = i === chunks.length - 1;
    const chunk = chunks[i];
    const extra = {
      ...(isFirst && replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
      ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    let sent = null;
    try {
      sent = await tgSend(chatId, threadId, formatMarkdownToHtml(chunk), {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...extra,
      });
    } catch {
      sent = await tgSend(chatId, threadId, chunk.slice(0, 4000), {
        disable_web_page_preview: true,
        ...extra,
      });
    }
    if (sent?.message_id) sentIds.push(sent.message_id);
  }
  return sentIds;
}

function cleanupOldTmp() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const f of fs.readdirSync(TMP_DIR)) {
      const p = path.join(TMP_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch {}
}

async function downloadTelegramFile(fileId, fallbackExt = '.bin', customName = '') {
  cleanupOldTmp();
  const info = await tg('getFile', { file_id: fileId });
  const remotePath = info.file_path;
  const ext = path.extname(remotePath) || fallbackExt;
  const safeBase = customName
    ? customName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60)
    : `tg_${Date.now()}${ext}`;
  const localName = customName ? `${Date.now()}_${safeBase}` : safeBase;
  const localPath = path.join(TMP_DIR, localName);

  if (WORKER_MODE) {
    const encoded = await gatewayCall('downloadFile', { file_path: remotePath });
    fs.writeFileSync(localPath, Buffer.from(encoded, 'base64'), { mode: 0o600 });
  } else {
    const res = await fetch(`${FILE_BASE}/${remotePath}`);
    if (!res.ok) throw new Error(`File download failed: ${res.status}`);
    fs.writeFileSync(localPath, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
  }
  return localPath;
}

function recordUsage(convId, usage) {
  if (!usage) return;
  const day = new Date().toISOString().slice(0, 10);
  const add = (bucket) => {
    bucket.turns = (bucket.turns || 0) + 1;
    bucket.input = (bucket.input || 0) + (usage.input || 0);
    bucket.output = (bucket.output || 0) + (usage.output || 0);
    bucket.thinking = (bucket.thinking || 0) + (usage.thinking || 0);
    bucket.cacheRead = (bucket.cacheRead || 0) + (usage.cacheRead || 0);
    bucket.total = (bucket.total || 0) + (usage.total || ((usage.input || 0) + (usage.output || 0)));
    bucket.costUsd = (bucket.costUsd || 0) + (usage.costUsd || 0);
    bucket.updatedAt = Date.now();
  };

  if (!state.usage.byDay[day]) state.usage.byDay[day] = {};
  add(state.usage.byDay[day]);

  if (convId) {
    if (!state.usage.byConv[convId]) state.usage.byConv[convId] = {};
    add(state.usage.byConv[convId]);
  }

  const days = Object.keys(state.usage.byDay).sort();
  while (days.length > 30) delete state.usage.byDay[days.shift()];
  const convKeys = Object.entries(state.usage.byConv)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  if (convKeys.length > 50) {
    state.usage.byConv = Object.fromEntries(convKeys.slice(0, 50));
  }
  saveState(state);
}

function recordConversation(ctx, convId, titlePreview, updateActive = true, projectKeyOverride = null, agentIdOverride = null) {
  if (!convId) return;
  if (updateActive) setCtxConv(ctx, convId);
  const pKey = projectKeyOverride || ctx.projectKey;
  const aId = agentIdOverride || ctx.agentId;
  const sk = `${pKey}:${aId}`;
  if (!state.history[sk]) state.history[sk] = [];
  const existing = state.history[sk].find((c) => c.id === convId);
  if (existing) {
    existing.updatedAt = Date.now();
  } else {
    state.history[sk].unshift({
      id: convId,
      title: (titlePreview || 'Чат').replace(/\s+/g, ' ').trim().slice(0, 50),
      updatedAt: Date.now(),
    });
  }
  state.history[sk] = state.history[sk]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 20);
  saveState(state);
}

function recordMsgRoutes(chatId, msgIds, convId, projectKey, agentId, workdir = null, jobKey = null) {
  if ((!convId && !jobKey) || !Array.isArray(msgIds) || msgIds.length === 0) return;
  if (!state.msgRoutes) state.msgRoutes = {};
  const ts = Date.now();
  for (const mid of msgIds) {
    if (!mid) continue;
    state.msgRoutes[`${chatId}:${mid}`] = { convId, projectKey, agentId, workdir, jobKey, ts };
  }
  const keys = Object.keys(state.msgRoutes);
  if (keys.length > 500) {
    const kept = Object.entries(state.msgRoutes)
      .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
      .slice(0, 400);
    state.msgRoutes = Object.fromEntries(kept);
  }
  saveState(state);
}

function getMsgRoute(chatId, msgId) {
  if (!msgId || !state.msgRoutes) return null;
  return state.msgRoutes[`${chatId}:${msgId}`] || null;
}

function resolveReplyTaskOpts(msg, ctx) {
  const replyId = msg?.reply_to_message?.message_id;
  if (!replyId) return null;
  // In Telegram forum topics, normal topic messages carry reply_to_message.message_id === threadId
  if (ctx.isTopic && replyId === ctx.threadId) return null;
  const route = getMsgRoute(ctx.chatId, replyId);
  if (!route) return null;
  const live = route.jobKey ? activeJobs.get(route.jobKey) : null;
  if (live && live.chatId === ctx.chatId && live.statusMsgId === replyId) {
    return {
      jobKeyOverride: live.jobKey,
      ...(live.convId ? { explicitConvId: live.convId } : {}),
      projectKeyOverride: live.projectKey,
      agentIdOverride: live.agentId,
      workdirOverride: live.cwd,
      parallelInTopic: Boolean(live.parallelInTopic),
      preserveMainConv: Boolean(live.parallelInTopic),
      replyToMsgId: msg.message_id,
    };
  }
  if (!route.convId) return null;

  const targetProject = (route.projectKey === '_root' || fs.existsSync(path.join(PROJECTS_DIR, route.projectKey)))
    ? route.projectKey
    : ctx.projectKey;
  const targetAgent = registry.getExact(route.agentId) ? route.agentId : ctx.agentId;

  const liveSession = [...activeJobs.values()].find((job) =>
    job.chatId === ctx.chatId && job.threadId === ctx.threadId &&
    job.convId === route.convId && job.projectKey === targetProject &&
    job.agentId === targetAgent && (!route.workdir || job.cwd === route.workdir));
  if (liveSession) {
    return {
      jobKeyOverride: liveSession.jobKey,
      explicitConvId: route.convId,
      projectKeyOverride: targetProject,
      agentIdOverride: targetAgent,
      workdirOverride: liveSession.cwd,
      parallelInTopic: Boolean(liveSession.parallelInTopic),
      preserveMainConv: Boolean(liveSession.parallelInTopic),
      replyToMsgId: msg.message_id,
    };
  }
  // A reply to the current conversation can use normal routing only in the same workspace.
  if (route.convId === ctx.convId && targetProject === ctx.projectKey && targetAgent === ctx.agentId &&
      (!route.workdir || route.workdir === getCtxWorkdir(ctx))) {
    return null;
  }

  return {
    jobKeyOverride: `sess:${ctx.chatId}:${ctx.threadId}:${route.convId}`,
    explicitConvId: route.convId,
    projectKeyOverride: targetProject,
    agentIdOverride: targetAgent,
    ...(route.workdir ? { workdirOverride: route.workdir } : {}),
    parallelInTopic: true,
    preserveMainConv: true,
    replyToMsgId: msg.message_id,
  };
}

// --- Parallel Jobs & Queues ---
let jobSeq = 1;
let taskSeq = 1;
const activeJobs = new Map(); // jobKey -> job object
const queues = new Map();     // jobKey -> task[]

function getQueue(jobKey) {
  if (!queues.has(jobKey)) queues.set(jobKey, []);
  return queues.get(jobKey);
}

function findJobById(jobId) {
  for (const job of activeJobs.values()) {
    if (job.jobId === jobId) return job;
  }
  return null;
}

function getJobsInContext(chatId, threadId) {
  const out = [];
  for (const job of activeJobs.values()) {
    if (job.chatId === chatId && (job.threadId || 0) === (threadId || 0)) out.push(job);
  }
  return out;
}

function stopJobsInContext(chatId, threadId) {
  let n = 0;
  for (const job of getJobsInContext(chatId, threadId)) {
    if (stopJob(job.jobKey, true)) n++;
  }
  return n;
}

function findQueuedTaskById(taskId) {
  for (const [jobKey, q] of queues.entries()) {
    const idx = q.findIndex((t) => t.id === taskId);
    if (idx !== -1) return { jobKey, q, idx, task: q[idx] };
  }
  return null;
}

function findOtherJobInSameCwd(jobKey, cwd) {
  for (const [k, job] of activeJobs.entries()) {
    if (k !== jobKey && job.cwd === cwd) return job;
  }
  return null;
}

function stopJob(jobKey, clearQueue = true) {
  if (clearQueue) queues.delete(jobKey);
  const job = activeJobs.get(jobKey);
  if (!job) return false;
  job.stopped = true;
  try { job.child.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    try { job.child.kill('SIGKILL'); } catch {}
  }, 3000);
  return true;
}

function stopAllJobs() {
  queues.clear();
  let count = 0;
  for (const k of [...activeJobs.keys()]) {
    if (stopJob(k, true)) count++;
  }
  return count;
}

function triggerSteer(jobKey, task) {
  const job = activeJobs.get(jobKey);
  if (!job) return false;
  const q = getQueue(jobKey);
  const idx = q.findIndex((t) => t.id === task.id);
  if (idx !== -1) q.splice(idx, 1);
  job.steered = true;
  job.steerTask = task;
  try { job.child.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    try { job.child.kill('SIGKILL'); } catch {}
  }, 2000);
  return true;
}

// --- Forum Topic auto-provisioning ---
function topicDeepLink(chatId, threadId) {
  const s = String(chatId || '');
  if (!s.startsWith('-100') || !threadId) return null;
  return `https://t.me/c/${s.slice(4)}/${threadId}`;
}

function nextParallelTopicTitle(chatId, projectKey, hint = '') {
  const label = getProjectLabel(projectKey);
  const cleanHint = (hint || '').replace(/^[🎤🖼📎]\s*/u, '').replace(/\s+/g, ' ').trim();
  if (cleanHint && cleanHint.length >= 3 && !/^ГС$|^Фото$|^Файл$/i.test(cleanHint)) {
    const short = cleanHint.length > 28 ? `${cleanHint.slice(0, 27)}…` : cleanHint;
    return `⚡ ${label} · ${short}`.slice(0, 128);
  }
  const existing = Object.values(state.contexts)
    .filter((c) => c.chatId === chatId && c.threadId > 1 && c.projectKey === projectKey)
    .length;
  return `⚡ ${label} · #${existing + 1}`.slice(0, 128);
}

async function createProjectTopic(chatId, projectKey, customTitle = '', opts = {}) {
  const label = getProjectLabel(projectKey);
  const name = (customTitle || (projectKey === '_root' ? '📁 Общий (projects)' : `📂 ${label}`)).slice(0, 128);
  const topic = await tg('createForumTopic', { chat_id: chatId, name });
  const threadId = topic.message_thread_id;
  const key = makeCtxKey(chatId, threadId);
  state.contexts[key] = {
    chatId,
    threadId,
    projectKey,
    agentId: opts.agentId || DEFAULT_AGENT,
    convId: null,
    models: opts.models ? { ...opts.models } : {},
    efforts: opts.efforts ? { ...opts.efforts } : {},
    workdir: opts.workdir || null,
    title: name,
    isTemp: Boolean(opts.isTemp),
    closed: false,
  };
  saveState(state);

  if (!opts.silent) {
    const ctx = getCtx(chatId, threadId);
    const menu = mainMenuPayload(ctx, true);
    const note = opts.isTemp
      ? `⚡ Временный топик для проекта <b>${escapeHtml(label)}</b>.\nКогда закончишь — нажми <b>🗑 Удалить топик</b> (история сохранится в /chats).\n\n`
      : `✅ Топик привязан к проекту <b>${escapeHtml(label)}</b>.\n\n`;
    await tgSend(chatId, threadId, `${note}${menu.text}`, {
      parse_mode: 'HTML',
      reply_markup: menu.reply_markup,
    }).catch(() => {});
  }
  return { threadId, name, url: topicDeepLink(chatId, threadId) };
}

async function syncProjectTopics(chatId, threadId) {
  let chatInfo;
  try {
    chatInfo = await tg('getChat', { chat_id: chatId });
  } catch (err) {
    await tgSend(chatId, threadId, `❌ Не удалось проверить чат: ${err.message}`);
    return;
  }
  if (!chatInfo.is_forum) {
    await tgSend(
      chatId,
      threadId,
      'ℹ️ Этот чат не является группой с темами.\n\nЧтобы работать по проектам в отдельных топиках:\n1. Создай приватную группу и включи в настройках <b>Темы (Topics)</b>.\n2. Добавь меня админом с правом <b>Управление темами</b>.\n3. Напиши <code>/sync</code> — я сам создам топики под все проекты.',
      { parse_mode: 'HTML' }
    );
    return;
  }

  const boundProjects = new Set(
    Object.values(state.contexts)
      .filter((c) => c.chatId === chatId && c.threadId > 1 && !c.isTemp)
      .map((c) => c.projectKey)
  );

  const wanted = ['_root', ...listProjects()];
  const created = [];
  const skipped = [];
  const failed = [];

  for (const proj of wanted) {
    if (boundProjects.has(proj)) {
      skipped.push(getProjectLabel(proj));
      continue;
    }
    try {
      const res = await createProjectTopic(chatId, proj);
      created.push(res.name);
      await new Promise((r) => setTimeout(r, 350));
    } catch (err) {
      failed.push(`${getProjectLabel(proj)}: ${err.message}`);
    }
  }

  const lines = ['🗂 <b>Синхронизация топиков завершена</b>', ''];
  if (created.length) lines.push(`✅ <b>Создано (${created.length}):</b>\n${created.map((n) => `• ${escapeHtml(n)}`).join('\n')}`);
  if (skipped.length) lines.push(`\n↩️ <b>Уже были (${skipped.length}):</b> ${escapeHtml(skipped.join(', '))}`);
  if (failed.length) {
    lines.push(`\n❌ <b>Ошибки:</b>\n${failed.map((f) => `• ${escapeHtml(f)}`).join('\n')}`);
    lines.push('\n<i>Проверь, что бот — админ группы с правом «Управление темами».</i>');
  }
  await tgSend(chatId, threadId, lines.join('\n'), { parse_mode: 'HTML' });
}

// --- UI Payloads ---
function usageText(ctx) {
  const convId = ctx.convId;
  const today = new Date().toISOString().slice(0, 10);

  const fmtBucket = (b) => {
    if (!b || !b.turns) return 'пока нет данных';
    const parts = [
      `ходов: <b>${b.turns}</b>`,
      `всего: <b>${fmtTokens(b.total)}</b>`,
      `in: <code>${fmtTokens(b.input)}</code> / out: <code>${fmtTokens(b.output)}</code>`,
    ];
    if (b.thinking) parts.push(`thinking: <code>${fmtTokens(b.thinking)}</code>`);
    if (b.cacheRead) parts.push(`cache: <code>${fmtTokens(b.cacheRead)}</code>`);
    if (b.costUsd > 0) parts.push(`~$${b.costUsd.toFixed(3)}`);
    return parts.join('\n  ');
  };

  const recentDays = Object.keys(state.usage.byDay).sort().slice(-7).reverse();
  const weekLines = recentDays.map((d) => {
    const b = state.usage.byDay[d];
    return `• <code>${d}</code>: <b>${fmtTokens(b.total)}</b> (${b.turns} ход.)`;
  });

  return [
    '📊 <b>Статистика токенов</b>',
    '',
    `💬 <b>Текущий чат</b> (<code>${convId ? convId.slice(0, 8) : 'новый'}</code>):`,
    `  ${fmtBucket(convId ? state.usage.byConv[convId] : null)}`,
    '',
    `📅 <b>Сегодня (${today}):</b>`,
    `  ${fmtBucket(state.usage.byDay[today])}`,
    weekLines.length ? `\n📈 <b>Последние дни:</b>\n${weekLines.join('\n')}` : '',
    '',
    '<i>Примечание: остаток % квоты аккаунта CLI показывает только в интерактивном tmux (/usage).</i>',
  ].filter(Boolean).join('\n');
}

function getDiffSummary(cwd) {
  try {
    execSync('git rev-parse --is-inside-work-tree', { cwd, stdio: 'ignore' });
  } catch {
    return { isRepo: false };
  }
  const branch = execSync('git status -sb', { cwd, encoding: 'utf8', timeout: 5000 }).trim();
  const unstaged = execSync('git diff --stat', { cwd, encoding: 'utf8', timeout: 5000 }).trim();
  const staged = execSync('git diff --cached --stat', { cwd, encoding: 'utf8', timeout: 5000 }).trim();
  const fullDiff = execSync('git diff HEAD 2>/dev/null || git diff', { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 5 * 1024 * 1024 });
  return { isRepo: true, branch, unstaged, staged, fullDiff };
}

function diffPayload(ctx) {
  const cwd = getCtxWorkdir(ctx);
  const label = getProjectLabel(ctx.projectKey);
  const info = getDiffSummary(cwd);
  if (!info.isRepo) {
    return {
      text: `📝 <b>Diff · ${escapeHtml(label)}</b>\n\nПапка <code>${escapeHtml(cwd)}</code> не является git-репозиторием.`,
      reply_markup: { inline_keyboard: [[{ text: '⬅️ Меню', callback_data: 'menu' }]] },
    };
  }
  const lines = [
    `📝 <b>Git Diff · ${escapeHtml(label)}</b>`,
    '',
    `<pre>${escapeHtml(info.branch.slice(0, 1200))}</pre>`,
  ];
  if (info.staged) lines.push(`<b>Staged:</b>\n<pre>${escapeHtml(info.staged.slice(0, 900))}</pre>`);
  if (info.unstaged) lines.push(`<b>Unstaged:</b>\n<pre>${escapeHtml(info.unstaged.slice(0, 900))}</pre>`);
  if (!info.staged && !info.unstaged) lines.push('✨ Рабочее дерево чистое.');

  const buttons = [];
  if (info.fullDiff.trim()) buttons.push({ text: '📄 Полный .diff файлом', callback_data: 'diff_file' });
  buttons.push({ text: '🔄 Обновить', callback_data: 'diff' });

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: [buttons, [{ text: '⬅️ Меню', callback_data: 'menu' }]] },
  };
}

function historyPayload(ctx, page = 0, convOverride = null) {
  const convId = convOverride || ctx.convId;
  const isCustomConv = Boolean(convOverride && convOverride !== ctx.convId && convOverride.length <= 45);
  const label = getProjectLabel(ctx.projectKey);
  if (!convId) {
    return {
      text: `📖 <b>История · ${escapeHtml(label)}</b>\n\nЧат ещё не начат — напиши первое сообщение или выбери прошлый чат в /chats.`,
      reply_markup: { inline_keyboard: [[{ text: '📜 Чаты', callback_data: 'chats' }, { text: '⬅️ Меню', callback_data: 'menu' }]] },
    };
  }
  const entries = loadTranscript(convId, DATA_DIR, false);
  if (entries.length === 0) {
    return {
      text: `📖 <b>История · ${escapeHtml(label)}</b> (<code>${convId.slice(0, 8)}</code>)\n\nСообщений в логе пока нет.`,
      reply_markup: { inline_keyboard: [[{ text: '📜 Чаты', callback_data: 'chats' }, { text: '⬅️ Меню', callback_data: 'menu' }]] },
    };
  }
  const rendered = renderHistoryPage(entries, page, 6);
  const header = `📖 <b>История · ${escapeHtml(label)}</b> (<code>${convId.slice(0, 8)}</code>)\nПоказано ${rendered.start}–${rendered.end} из ${rendered.total} (стр. ${rendered.page + 1}/${rendered.totalPages})\n\n`;
  const nav = [];
  const cbPrefix = isCustomConv ? `histc:${convId}:` : 'hist:';
  if (rendered.page + 1 < rendered.totalPages) {
    nav.push({ text: '⬅️ Раньше', callback_data: `${cbPrefix}${rendered.page + 1}` });
  }
  if (rendered.page > 0) {
    nav.push({ text: 'Новее ➡️', callback_data: `${cbPrefix}${rendered.page - 1}` });
  }
  const rows = [];
  if (nav.length) rows.push(nav);
  rows.push([
    { text: '📄 Весь чат (.md)', callback_data: isCustomConv ? `hf:${convId}` : 'histfile' },
    { text: '📜 Чаты', callback_data: 'chats' },
    { text: '⬅️ Меню', callback_data: 'menu' },
  ]);
  return {
    text: (header + rendered.text).slice(0, 4000),
    reply_markup: { inline_keyboard: rows },
  };
}

function mainMenuPayload(ctx, isForumChat = false) {
  const agent = registry.get(ctx.agentId);
  const activeModel = ctx.models[agent.id] || 'по умолчанию';
  const activeEffort = agent.supportsEffort && ctx.efforts[agent.id] ? ` · ${ctx.efforts[agent.id]}` : '';
  const jk = getJobKey(ctx);
  const curJob = activeJobs.get(jk);
  const topicJobs = getJobsInContext(ctx.chatId, ctx.threadId);
  const qLen = getQueue(jk).length;
  const totalRunning = activeJobs.size;
  let runningText;
  if (topicJobs.length > 1) {
    runningText = `⚙️ Работает параллельно здесь: ${topicJobs.length}`;
  } else if (curJob) {
    runningText = `⚙️ Работает (${Math.round((Date.now() - curJob.startedAt) / 1000)}s)`;
  } else if (topicJobs.length === 1) {
    runningText = `⚙️ Параллельный чат (${Math.round((Date.now() - topicJobs[0].startedAt) / 1000)}s)`;
  } else if (totalRunning > 0) {
    runningText = `🟢 Свободен (в др. чатах идут: ${totalRunning})`;
  } else {
    runningText = '🟢 Свободен';
  }
  const notifyLabel = state.tmuxNotify !== false ? '🔔 Пуши tmux: ВКЛ' : '🔕 Пуши tmux: ВЫКЛ';
  const selectedDir = getCtxWorkdir(ctx);
  const topicBadge = ctx.isTopic ? (ctx.isTemp ? ' · <i>временный топик</i>' : ' · <i>топик</i>') : '';

  const text = [
    `🤖 <b>VPS Coding Agents</b>${topicBadge}`,
    '',
    `🧠 <b>Агент:</b> <code>${escapeHtml(agent.name)}</code>${agent.resolvedBin ? '' : ' ⚠️ не установлен'}`,
    `🎛 <b>Модель:</b> <code>${escapeHtml(activeModel)}${escapeHtml(activeEffort)}</code>`,
    `📂 <b>Проект:</b> <code>${escapeHtml(getProjectLabel(ctx.projectKey))}</code>`,
    `🌿 <b>Ветка:</b> <code>${escapeHtml(branchName(selectedDir))}</code>`,
    `📁 <b>Папка:</b> <code>${escapeHtml(selectedDir)}</code>`,
    `💬 <b>Чат:</b> <code>${ctx.convId ? ctx.convId.slice(0, 8) : 'новый'}</code>`,
    `📊 <b>Статус:</b> ${runningText}${qLen ? ` (в очереди: ${qLen})` : ''}`,
    '',
    'Пиши текст, ГС, скрин, <code>/bg задача</code> (параллельно здесь) или <code>!команда</code>.',
  ].join('\n');

  const keyboard = [
    [
      { text: '📂 Проекты', callback_data: 'projects' },
      { text: `🧠 ${agent.shortName}`, callback_data: 'agents' },
      { text: '🎛 Модель', callback_data: 'models' },
    ],
    [
      { text: '📜 Чаты', callback_data: 'chats' },
      { text: '📖 История', callback_data: 'hist:0' },
      { text: '🆕 Новый чат', callback_data: 'new_chat' },
    ],
    [
      { text: '🌿 Ветка / worktree', callback_data: 'workspace' },
      { text: '📝 Diff', callback_data: 'diff' },
      { text: '📊 Токены', callback_data: 'usage' },
      { text: '➕ Проект', callback_data: 'new_project' },
    ],
  ];

  if (isForumChat || ctx.isTopic) {
    keyboard.push([
      { text: '⚡ Временный топик', callback_data: 'quick_topic' },
      { text: '🗂 Синхр. топики', callback_data: 'sync_topics' },
    ]);
  }

  if (ctx.isTopic) {
    keyboard.push([
      ctx.closed
        ? { text: '🔓 Открыть топик', callback_data: 'topic_reopen' }
        : { text: '🔒 Закрыть топик', callback_data: 'topic_close' },
      { text: '🗑 Удалить топик', callback_data: 'topic_del_ask' },
    ]);
  }

  keyboard.push([
    { text: notifyLabel, callback_data: 'toggle_notify' },
    { text: `🖥 VPS (${totalRunning} активн.)`, callback_data: 'status' },
  ]);

  if (curJob) {
    const topRow = [{ text: '⏹ Остановить задачу', callback_data: `stopj:${curJob.jobId}` }];
    if (isForumChat || ctx.isTopic) {
      topRow.push({ text: '⚡ Временный топик', callback_data: 'quick_topic' });
    }
    keyboard.unshift(topRow);
  } else if (topicJobs.length > 0) {
    keyboard.unshift([{ text: `⏹ Стоп параллельную (${topicJobs.length})`, callback_data: `stopj:${topicJobs[0].jobId}` }]);
  }

  return { text, reply_markup: { inline_keyboard: keyboard } };
}

function modelsMenuPayload(ctx) {
  const agent = registry.get(ctx.agentId);
  const curModel = ctx.models[agent.id] || '';
  const curEffort = ctx.efforts[agent.id] || '';
  const list = agent.listModels ? agent.listModels(agent.resolvedBin) : [];

  const rows = [
    [{ text: `${!curModel ? '✅ ' : ''}По умолчанию (из настроек CLI)`, callback_data: 'setmodel:' }],
  ];

  const preferred = list.length > 12
    ? list.filter((m) => /neon-(high|xhigh|medium)|flash-(high|medium)|opus-5-5-(high|medium)|sonnet-5-5-(high|medium)|gpt-oss/i.test(m.id)).slice(0, 12)
    : list;
  const shown = preferred.length > 0 ? preferred : list.slice(0, 12);

  for (const m of shown) {
    rows.push([{ text: `${curModel === m.id ? '✅ ' : ''}${m.label}`, callback_data: `setmodel:${m.id}` }]);
  }

  if (agent.supportsEffort) {
    const levelIds = agent.effortLevels || ['low', 'medium', 'high', 'xhigh'];
    const levels = [
      { id: '', label: 'Auto' },
      ...levelIds.map((id) => ({ id, label: id === 'medium' ? 'med' : id })),
    ];
    rows.push(levels.map((l) => ({
      text: `${curEffort === l.id ? '✅ ' : ''}${l.label}`,
      callback_data: `seteffort:${l.id}`,
    })));
  }

  rows.push([{ text: '⬅️ Меню', callback_data: 'menu' }]);

  return {
    text: [
      `🎛 <b>Модель и Effort · ${escapeHtml(agent.name)}</b>`,
      '',
      `Модель: <code>${escapeHtml(curModel || 'по умолчанию')}</code>`,
      agent.supportsEffort ? `Effort: <code>${escapeHtml(curEffort || 'по умолчанию')}</code>` : '',
    ].filter(Boolean).join('\n'),
    reply_markup: { inline_keyboard: rows },
  };
}

function agentsMenuPayload(ctx) {
  const curId = ctx.agentId;
  const rows = registry.list().map((a) => {
    const installed = Boolean(a.resolvedBin);
    const active = a.id === curId;
    const prefix = active ? '✅ ' : (installed ? '🟢 ' : '⚪ ');
    return [{ text: `${prefix}${a.name}${installed ? '' : ' (не установлен)'}`, callback_data: `agent:${a.id}` }];
  });
  rows.push([{ text: '⬅️ Меню', callback_data: 'menu' }]);
  return {
    text: '🧠 <b>Выбор CLI-агента</b>\n\n🟢 — установлен, можно переключаться сразу.\n⚪ — пока не установлен (нажми для команды установки).',
    reply_markup: { inline_keyboard: rows },
  };
}

function projectsMenuPayload(ctx) {
  const dirs = listProjects();
  const cur = ctx.projectKey;
  const rows = [
    [{ text: `${cur === '_root' ? '✅ ' : '📁 '}Общий (${PROJECTS_DIR})`, callback_data: 'select:_root' }],
  ];
  for (let i = 0; i < dirs.length; i += 2) {
    rows.push(dirs.slice(i, i + 2).map((name) => ({
      text: `${cur === name ? '✅ ' : '📂 '}${name}`,
      callback_data: `select:${name}`,
    })));
  }
  rows.push([
    { text: '➕ Создать проект', callback_data: 'new_project' },
    { text: '⬅️ Меню', callback_data: 'menu' },
  ]);
  return {
    text: `📂 <b>Выбери проект</b>${ctx.isTopic ? ' (для этого топика)' : ''}\nТекущий: <code>${escapeHtml(getProjectLabel(cur))}</code>`,
    reply_markup: { inline_keyboard: rows },
  };
}

function chatsMenuPayload(ctx) {
  const agent = registry.get(ctx.agentId);
  const sk = `${ctx.projectKey}:${agent.id}`;
  const activeId = ctx.convId;

  const mergedMap = new Map();
  for (const item of (state.history[sk] || [])) {
    mergedMap.set(item.id, { ...item, external: false });
  }
  if (agent.id === 'agy') {
    for (const ext of listExternalAgyChats(getProjectDir(ctx.projectKey), PROJECTS_DIR, 10)) {
      if (!mergedMap.has(ext.id)) {
        mergedMap.set(ext.id, ext);
      } else {
        const curItem = mergedMap.get(ext.id);
        curItem.steps = ext.steps;
        if (ext.updatedAt > (curItem.updatedAt || 0)) curItem.updatedAt = ext.updatedAt;
      }
    }
  }

  const list = [...mergedMap.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 10);

  const rows = [];
  for (const item of list) {
    const icon = item.id === activeId ? '✅ ' : (item.external ? '🖥 ' : '💬 ');
    const stepsTag = item.steps ? ` (${item.steps})` : '';
    const label = `${icon}${(item.title || item.id.slice(0, 8)).slice(0, 34)}${stepsTag}`;
    rows.push([{ text: label, callback_data: `conv:${item.id}` }]);
  }

  rows.push([
    { text: '📖 История текущего', callback_data: 'hist:0' },
    { text: '🆕 Новый чат', callback_data: 'new_chat' },
    { text: '⬅️ Меню', callback_data: 'menu' },
  ]);

  const hint = agent.id === 'agy'
    ? '💬 — чаты бота, 🖥 — чаты с компа/tmux (можно продолжить прямо здесь):'
    : 'Выбери чат или начни новый:';

  return {
    text: `📜 <b>Чаты</b> <code>${escapeHtml(getProjectLabel(ctx.projectKey))}</code> · <code>${escapeHtml(agent.shortName)}</code>\n${list.length ? hint : 'Чатов пока нет — просто напиши сообщение.'}`,
    reply_markup: { inline_keyboard: rows },
  };
}

function statusPayload(ctx) {
  let tmuxOut = '(нет)';
  try { tmuxOut = execSync('tmux ls 2>/dev/null || true', { encoding: 'utf8' }).trim() || '(нет)'; } catch {}
  let memOut = '';
  try { memOut = execSync("free -h | awk '/Mem:/ {print $3 \"/\" $2}'", { encoding: 'utf8' }).trim(); } catch {}
  let diskOut = '';
  try { diskOut = execSync("df -h / | awk 'NR==2 {print $3 \"/\" $2 \" (\" $5 \")\"}'", { encoding: 'utf8' }).trim(); } catch {}

  const agentsSummary = registry.list()
    .map((a) => `${a.resolvedBin ? '🟢' : '⚪'} ${a.shortName}`)
    .join('  ');

  const activeLines = [];
  const stopRows = [];
  for (const job of activeJobs.values()) {
    const sec = Math.round((Date.now() - job.startedAt) / 1000);
    const parTag = job.parallelInTopic ? '🔀 ' : '';
    const convShort = job.convId ? ` #${job.convId.slice(0, 4)}` : '';
    const lbl = `${parTag}${getProjectLabel(job.projectKey)} · ${job.agentId}${convShort}`;
    activeLines.push(`• <code>${escapeHtml(lbl)}</code> (${sec}s) · 🌿 ${escapeHtml(branchName(job.cwd))}\n  <code>${escapeHtml(job.cwd)}</code> — ${escapeHtml(job.latestAction.slice(0, 40))}`);
    stopRows.push([{ text: `⏹ Стоп: ${lbl.slice(0, 28)}`, callback_data: `stopj:${job.jobId}` }]);
  }
  if (activeJobs.size > 1) {
    stopRows.push([{ text: '🛑 Остановить ВСЕ задачи', callback_data: 'stopall' }]);
  }

  const text = [
    '🖥 <b>Статус VPS</b>',
    '',
    `🤖 Агенты: ${escapeHtml(agentsSummary)}`,
    `⚙️ Активных задач: <b>${activeJobs.size}</b>`,
    activeLines.length ? activeLines.join('\n') : '',
    `🔔 Пуши tmux: ${state.tmuxNotify !== false ? 'ВКЛ' : 'ВЫКЛ'}`,
    memOut ? `🧠 RAM: <code>${escapeHtml(memOut)}</code>` : '',
    diskOut ? `💾 Диск: <code>${escapeHtml(diskOut)}</code>` : '',
    '',
    `🖥 <b>tmux-сессии:</b>\n<pre>${escapeHtml(tmuxOut)}</pre>`,
  ].filter(Boolean).join('\n');

  stopRows.push([{ text: '🔄 Обновить', callback_data: 'status' }, { text: '⬅️ Меню', callback_data: 'menu' }]);
  return { text, reply_markup: { inline_keyboard: stopRows } };
}

function runQuickShell(ctx, cmd) {
  const cwd = getCtxWorkdir(ctx);
  const label = getProjectLabel(ctx.projectKey);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', cmd], {
      cwd,
      env: agentEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const append = (chunk) => { if (out.length < 200_000) out += chunk.toString('utf8'); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, 30000);

    child.on('close', async (code) => {
      clearTimeout(timer);
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
      const icon = timedOut ? '⏱' : (code === 0 ? '✅' : '❌');
      const header = `${icon} <code>[${escapeHtml(label)}] $ ${escapeHtml(cmd.slice(0, 120))}</code> (${sec}s, exit ${code ?? '?'})`;
      const clean = out.trim();
      if (!clean) {
        await tgSend(ctx.chatId, ctx.threadId, `${header}\n<i>(пустой вывод)</i>`, { parse_mode: 'HTML' }).catch(() => {});
      } else if (clean.length <= 3400) {
        await tgSend(ctx.chatId, ctx.threadId, `${header}\n<pre>${escapeHtml(clean)}</pre>`, { parse_mode: 'HTML' }).catch(async () => {
          await tgSend(ctx.chatId, ctx.threadId, `${cmd}\n\n${clean.slice(0, 3800)}`);
        });
      } else {
        await tgSend(ctx.chatId, ctx.threadId, `${header}\n<pre>${escapeHtml(clean.slice(-2500))}</pre>\n<i>Показан хвост, полный вывод в файле ниже.</i>`, { parse_mode: 'HTML' }).catch(() => {});
        await tgSendDocument(ctx.chatId, ctx.threadId, 'shell-output.txt', clean, `$ ${cmd.slice(0, 200)}`).catch(() => {});
      }
      resolve();
    });
  });
}

async function transcribeAudioViaFallback(audioPath) {
  const transcriber = registry.list().find((a) => a.supportsAudio && a.resolvedBin);
  if (!transcriber) return null;

  const prompt = `Прослушай аудиофайл ${audioPath} через инструмент чтения файлов и выведи ТОЛЬКО дословную расшифровку речи пользователя, без пояснений и форматирования.`;
  const args = transcriber.buildArgs({ prompt, convId: null });

  return new Promise((resolve) => {
    const child = spawn(transcriber.resolvedBin, args, {
      cwd: TMP_DIR,
      env: agentEnv({ AGY_BOT_SILENT: '1' }),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const acc = { convId: null, action: '', streamed: '', finalText: '', durationSec: null, status: null, usage: null };
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try { transcriber.parseLine(line, acc); } catch {}
      }
    });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(null); }, 45000);
    child.on('close', () => { clearTimeout(timer); resolve((acc.finalText || acc.streamed).trim() || null); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

async function enqueueTask(ctx, taskData, immediateSteer = false) {
  const jobKey = taskData.jobKeyOverride || getJobKey(ctx);
  const task = {
    id: taskSeq++,
    jobKey,
    chatId: ctx.chatId,
    threadId: ctx.threadId,
    projectKey: taskData.projectKeyOverride || ctx.projectKey,
    agentId: taskData.agentIdOverride || ctx.agentId,
    workdir: taskData.workdirOverride || getCtxWorkdir(ctx),
    ...taskData,
  };
  if (task.explicitConvId === undefined) task.explicitConvId = ctx.convId || null;

  if (activeJobs.has(jobKey)) {
    if (immediateSteer) {
      triggerSteer(jobKey, task);
      await tgSend(
        ctx.chatId,
        ctx.threadId,
        '⚡ Прерываю текущий шаг и отправляю новую инструкцию в этот же чат...',
        task.replyToMsgId ? { reply_parameters: { message_id: task.replyToMsgId, allow_sending_without_reply: true } } : {}
      );
      return;
    }
    const q = getQueue(jobKey);
    q.push(task);
    const canForkTopic = Boolean(ctx.isTopic || task.isForumChat);
    const topRow = [{ text: '🔀 Параллельно здесь', callback_data: `par:${task.id}` }];
    if (canForkTopic) topRow.push({ text: '⚡ Временный топик', callback_data: `fork:${task.id}` });
    const inline_keyboard = [
      topRow,
      [
        { text: '⚡ Перебить сейчас', callback_data: `steer:${task.id}` },
        { text: '❌ Отменить', callback_data: `unqueue:${task.id}` },
      ],
    ];
    await tgSend(
      ctx.chatId,
      ctx.threadId,
      `⏳ Агент ещё занят — сообщение в очереди (#${q.length}).\nЗапустить параллельно прямо здесь${canForkTopic ? ', вынести во временный топик' : ''}, перебить текущий шаг или подождать?`,
      {
        ...(task.userMsgId ? { reply_parameters: { message_id: task.userMsgId, allow_sending_without_reply: true } } : {}),
        reply_markup: { inline_keyboard },
      }
    );
    return;
  }
  // Fire and forget so other topics/projects/parallel chats can execute concurrently!
  runNextTask(task).catch((err) => console.error('runNextTask error:', err));
}

async function runNextTask(task) {
  const {
    jobKey,
    chatId,
    threadId,
    displayTitle,
    projectKey,
    agentId,
    audioPath,
    imagePath,
    caption,
    parallelInTopic,
    preserveMainConv,
    replyToMsgId,
  } = task;
  let { prompt } = task;
  const ctx = getCtx(chatId, threadId);
  const agent = registry.get(agentId);
  const cwd = registeredWorktree(getProjectDir(projectKey), task.workdir) || getProjectDir(projectKey);
  const launchBranch = branchName(cwd);
  const label = getProjectLabel(projectKey);
  const baseTag = `${label} · ${agent.shortName}`;

  if (!agent.resolvedBin) {
    await tgSend(
      chatId,
      threadId,
      `⚠️ Агент <b>${escapeHtml(agent.name)}</b> не установлен на VPS.\n\nУстановить:\n<pre>${escapeHtml(agent.installHint)}</pre>\nИли переключи агента в /agent.`,
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🧠 Выбрать агента', callback_data: 'agents' }]] },
      }
    );
    return;
  }

  // Parallel same-folder worktree safety guard
  const sibling = findOtherJobInSameCwd(jobKey, cwd);
  const siblingWarn = sibling
    ? `\n⚠️ В папке ${label} уже идёт параллельная задача — агент предупреждён про git worktree.`
    : '';
  if (sibling) {
    prompt = `[SYSTEM NOTE: В папке ${cwd} прямо сейчас параллельно работает другая сессия агента. Не перезаписывай чужие незакоммиченные правки; если задача требует правок кода, работай в отдельном git worktree.]\n\n${prompt}`;
  }

  const convId = task.explicitConvId !== undefined ? task.explicitConvId : (ctx.convId || null);
  const formatTag = (cid) => {
    if (!parallelInTopic) return baseTag;
    const short = cid ? ` · #${cid.slice(0, 4)}` : '';
    return `🔀 ${baseTag}${short}`;
  };

  const jobId = jobSeq++;
  let statusMsgId = null;
  try {
    const sent = await tgSend(
      chatId,
      threadId,
      `⏳ [${formatTag(convId)}] ${audioPath && !agent.supportsAudio ? 'Расшифровываю ГС...' : 'Думаю...'}
🌿 Старт: ${launchBranch} · ${cwd}${siblingWarn}`,
      {
        ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
        reply_markup: { inline_keyboard: [[{ text: '⏹ Стоп', callback_data: `stopj:${jobId}` }]] },
      }
    );
    statusMsgId = sent.message_id;
    if (statusMsgId) recordMsgRoutes(chatId, [statusMsgId], convId, projectKey, agent.id, cwd, jobKey);
  } catch {}

  let transcriptPrefix = '';
  if (audioPath && !agent.supportsAudio) {
    const transcript = await transcribeAudioViaFallback(audioPath);
    if (!transcript) {
      if (statusMsgId) await tg('deleteMessage', { chat_id: chatId, message_id: statusMsgId }).catch(() => {});
      await tgSend(chatId, threadId, `⚠️ ${agent.name} не читает аудио напрямую, и не удалось расшифровать ГС.`);
      return;
    }
    transcriptPrefix = `🎤 ${transcript}\n\n`;
    prompt = caption ? `${transcript}\n\nДополнение: ${caption}` : transcript;
  }

  const model = ctx.models[agent.id] || null;
  const effort = agent.supportsEffort ? (ctx.efforts[agent.id] || null) : null;
  const args = agent.buildArgs({ prompt, convId, imagePath, model, effort });

  const startedAt = Date.now();
  const fileToken = randomBytes(32).toString('hex');
  agentFileRoutes.set(fileToken, { token: fileToken, chatId, threadId });
  const child = spawn(agent.resolvedBin, args, {
    cwd,
    env: agentEnv({ AGY_BOT_SILENT: '1', AGY_FILE_SOCKET: AGENT_FILE_SOCKET, AGY_FILE_TOKEN: fileToken, ...(agent.env || {}) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const jobObj = {
    jobId,
    jobKey,
    child,
    cwd,
    startedAt,
    projectKey,
    agentId: agent.id,
    convId,
    parallelInTopic: Boolean(parallelInTopic),
    stopped: false,
    resetConvOnExit: false,
    steered: false,
    steerTask: null,
    statusMsgId,
    chatId,
    threadId,
    latestAction: 'Думаю...',
  };
  activeJobs.set(jobKey, jobObj);

  let lastStatusText = '';
  let lastEditAt = 0;
  let stderrBuf = '';

  const acc = {
    convId,
    action: 'Думаю...',
    streamed: '',
    finalText: '',
    durationSec: null,
    status: null,
    usage: null,
    onInit(id) {
      jobObj.convId = id;
      const currentCtx = getCtx(chatId, threadId);
      const stillSelected = currentCtx.projectKey === projectKey && currentCtx.agentId === agent.id && getCtxWorkdir(currentCtx) === cwd;
      recordConversation(currentCtx, id, displayTitle, stillSelected && !jobObj.resetConvOnExit && !preserveMainConv, projectKey, agent.id);
      if (statusMsgId) recordMsgRoutes(chatId, [statusMsgId], id, projectKey, agent.id, cwd, jobKey);
    },
  };

  // Use the same contextual buttons for live loop replies and the final answer.
  const replyMarkup = (running = false) => {
    const rows = [];
    if (running) rows.push([{ text: '⏹ Стоп', callback_data: `stopj:${jobId}` }]);
    if (parallelInTopic && acc.convId && acc.convId.length <= 45) rows.push([
      { text: '📖 История', callback_data: `histc:${acc.convId}:0` },
      { text: '📌 Сделать основным', callback_data: `pinconv:${acc.convId}` },
      { text: '📝 Diff', callback_data: 'diff' },
    ]);
    else rows.push([
      { text: `📂 ${label}`, callback_data: 'projects' },
      { text: `🧠 ${agent.shortName}`, callback_data: 'agents' },
      { text: '📖 История', callback_data: 'hist:0' },
      { text: '📝 Diff', callback_data: 'diff' },
    ]);
    const currentCtx = getCtx(chatId, threadId);
    if (currentCtx.isTopic && currentCtx.isTemp) rows.push([
      { text: '🔒 Закрыть топик', callback_data: 'topic_close' },
      { text: '🗑 Удалить топик', callback_data: 'topic_del_ask' },
    ]);
    return { inline_keyboard: rows };
  };

  // /loop may keep the Claude process alive for hours. Deliver completed assistant
  // messages before exit instead of showing only their last 450 characters.
  const liveTexts = [];
  const pendingLive = new Set();
  let liveSendQueue = Promise.resolve();
  const queueLiveReply = (text) => {
    liveSendQueue = liveSendQueue.then(async () => {
      const body = text.trim();
      if (!body) return;
      const first = liveTexts.length === 0;
      const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const header = `⏳ [${formatTag(acc.convId)}] ${elapsed}s\n🌿 Старт: ${launchBranch} · ${cwd}`;
      const ids = await sendFormatted(chatId, threadId, `${header}\n\n${first ? transcriptPrefix : ''}${body}`, replyMarkup(true), first ? replyToMsgId : null);
      if (!ids.length) return;
      liveTexts.push(body);
      if (acc.convId) recordMsgRoutes(chatId, ids, acc.convId, projectKey, agent.id, cwd, jobKey);
      acc.action = '🔄 Продолжаю работу...';
      await updateStatus(true);
    }).catch((err) => console.error('Live reply delivery failed:', err));
  };
  const scheduleLiveReply = (text) => {
    // Short calls keep their usual single answer+footer; a continuing loop sends after this grace.
    const timer = setTimeout(() => { pendingLive.delete(timer); queueLiveReply(text); }, 1500);
    pendingLive.add(timer);
  };

  const typingInterval = setInterval(() => {
    tg('sendChatAction', { chat_id: chatId, ...threadExtra(threadId), action: 'typing' }).catch(() => {});
  }, 4500);
  tg('sendChatAction', { chat_id: chatId, ...threadExtra(threadId), action: 'typing' }).catch(() => {});

  async function updateStatus(force = false) {
    jobObj.latestAction = acc.action;
    if (!statusMsgId) return;
    const now = Date.now();
    if (!force && now - lastEditAt < 2000) return;
    const elapsed = Math.max(1, Math.round((now - startedAt) / 1000));
    const preview = !liveTexts.length && acc.streamed.trim() ? `\n\n${acc.streamed.trim().slice(-450)}` : '';
    const nextText = `⏳ [${formatTag(acc.convId)}] ${elapsed}s\n🌿 Старт: ${launchBranch} · ${cwd}\n${acc.action}${siblingWarn}${preview}`.slice(0, 3900);
    if (nextText === lastStatusText) return;
    lastStatusText = nextText;
    lastEditAt = now;
    try {
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: statusMsgId,
        text: nextText,
        reply_markup: { inline_keyboard: [[{ text: '⏹ Стоп', callback_data: `stopj:${jobId}` }]] },
      });
    } catch {}
  }

  let stdoutLineBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutLineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutLineBuf.indexOf('\n')) !== -1) {
      const line = stdoutLineBuf.slice(0, nl).trim();
      stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const before = acc.streamed.length;
        agent.parseLine(line, acc);
        if (agent.id === 'claude' && acc.streamed.length > before) scheduleLiveReply(acc.streamed.slice(before));
        updateStatus();
      } catch {}
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });

  const exitCode = await new Promise((resolve) => {
    child.on('close', (code) => resolve(code));
    child.on('error', (err) => { stderrBuf += `\n${err.message}`; resolve(1); });
  });

  clearInterval(typingInterval);
  for (const timer of pendingLive) clearTimeout(timer); // short calls use their original final message
  pendingLive.clear();
  await liveSendQueue; // don't let the footer overtake the last live response
  const wasStopped = jobObj.stopped;
  const wasSteered = jobObj.steered;
  const nextSteerTask = jobObj.steerTask;
  activeJobs.delete(jobKey);
  agentFileRoutes.delete(fileToken);

  const latestCtx = getCtx(chatId, threadId);
  if (acc.convId) {
    const stillSelected = latestCtx.projectKey === projectKey && latestCtx.agentId === agent.id && getCtxWorkdir(latestCtx) === cwd;
    recordConversation(latestCtx, acc.convId, displayTitle, stillSelected && !jobObj.resetConvOnExit && !preserveMainConv, projectKey, agent.id);
  }
  if (acc.usage) {
    recordUsage(acc.convId, acc.usage);
  }

  if (statusMsgId) {
    await tg('deleteMessage', { chat_id: chatId, message_id: statusMsgId }).catch(() => {});
  }

  const totalSec = acc.durationSec != null
    ? acc.durationSec.toFixed(1)
    : ((Date.now() - startedAt) / 1000).toFixed(1);

  const tag = formatTag(acc.convId);
  const footerMarkup = replyMarkup();

  if (wasSteered && nextSteerTask) {
    if (parallelInTopic && acc.convId && nextSteerTask.explicitConvId == null) {
      nextSteerTask.explicitConvId = acc.convId;
      nextSteerTask.parallelInTopic = true;
      nextSteerTask.preserveMainConv = true;
    }
    await runNextTask(nextSteerTask);
    return;
  } else if (wasStopped) {
    const sent = await tgSend(chatId, threadId, `⏹ [${tag}] Остановлено (${totalSec}s).`, {
      ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
      reply_markup: footerMarkup,
    }).catch(() => null);
    if (sent?.message_id && acc.convId) recordMsgRoutes(chatId, [sent.message_id], acc.convId, projectKey, agent.id, cwd);
  } else if (exitCode !== 0 && !acc.finalText && !acc.streamed.trim()) {
    const errSnippet = stderrBuf.trim().slice(-800) || `Код выхода: ${exitCode}`;
    const sent = await tgSend(chatId, threadId, `❌ [${tag}] Ошибка запуска:\n${errSnippet}\n\nЕсли сломался старый чат — нажми /new.`, {
      ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
      reply_markup: footerMarkup,
    }).catch(() => null);
    if (sent?.message_id && acc.convId) recordMsgRoutes(chatId, [sent.message_id], acc.convId, projectKey, agent.id, cwd);
  } else {
    const body = (acc.finalText || acc.streamed).trim() || '(ответ пустой)';
    if (acc.convId) {
      appendLocalTranscript(DATA_DIR, acc.convId, 'user', displayTitle || prompt);
      appendLocalTranscript(DATA_DIR, acc.convId, 'assistant', body);
    }
    const statusIcon = exitCode !== 0 || (acc.status && acc.status !== 'SUCCESS') ? '⚠️' : '✅';
    const tokTag = acc.usage?.total ? ` · ${fmtTokens(acc.usage.total)} tok` : '';
    const replyHint = parallelInTopic && acc.convId ? '\n↩️ Reply на этот ответ продолжит этот чат' : '';
    // A long-lived /loop already sent its assistant messages. Send only the footer on exit,
    // except when the result contains new text that did not arrive in an assistant event.
    const finalText = acc.finalText.trim();
    const alreadyDelivered = liveTexts.length > 0 && (!finalText || finalText === liveTexts.at(-1) || finalText === acc.streamed.trim());
    const full = alreadyDelivered
      ? `${statusIcon} [${tag}] ${totalSec}s${tokTag}${replyHint}`
      : `${transcriptPrefix}${body}\n\n${statusIcon} [${tag}] ${totalSec}s${tokTag}${replyHint}`;
    const sentIds = await sendFormatted(chatId, threadId, full, footerMarkup, alreadyDelivered ? null : replyToMsgId);
    if (acc.convId && sentIds.length) recordMsgRoutes(chatId, sentIds, acc.convId, projectKey, agent.id, cwd, jobKey);
  }

  const q = getQueue(jobKey);
  if (q.length > 0 && !wasStopped) {
    const next = q.shift();
    if (parallelInTopic && acc.convId && next.explicitConvId == null) {
      next.explicitConvId = acc.convId;
      next.parallelInTopic = true;
      next.preserveMainConv = true;
    }
    await runNextTask(next);
  }
}

// --- Handlers ---
async function handleCallback(cq) {
  if (cq.from?.id !== OWNER_ID) {
    console.error(`Blocked callback from unauthorized user: ${cq.from?.id}`);
    return;
  }
  const chatId = cq.message?.chat?.id;
  const threadId = getThreadId(cq.message);
  const isForumChat = Boolean(cq.message?.chat?.is_forum);
  const msgId = cq.message?.message_id;
  const data = cq.data || '';
  const ctx = getCtx(chatId, threadId);
  const answer = (text = '') => tg('answerCallbackQuery', { callback_query_id: cq.id, text }).catch(() => {});

  const editOrSend = async (payload) => {
    await tg('editMessageText', {
      chat_id: chatId,
      message_id: msgId,
      text: payload.text,
      parse_mode: 'HTML',
      reply_markup: payload.reply_markup,
    }).catch(async () => {
      await tgSend(chatId, threadId, payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup });
    });
  };

  if (data === 'menu') {
    delete state.pendingAction[ctx.key];
    saveState(state);
    await answer();
    await editOrSend(mainMenuPayload(ctx, isForumChat));
    return;
  }

  if (data === 'workspace') {
    await answer();
    await editOrSend(workspaceMenuPayload(ctx));
    return;
  }

  if (data.startsWith('ws:') || data.startsWith('wsbranch:')) {
    const base = getProjectDir(ctx.projectKey);
    const trees = worktreeList(base).slice(0, 20);
    const isBranch = data.startsWith('wsbranch:');
    const index = Number(data.slice(isBranch ? 9 : 3));
    const choices = isBranch
      ? localBranches(base).filter((name) => !trees.some((tree) => tree.branch === name)).slice(0, 20)
      : trees;
    if (!Number.isInteger(index) || index < 0 || index >= choices.length) { await answer('Список изменился, открой его снова'); return; }
    try {
      const dir = isBranch
        ? selectBranch(base, PROJECTS_DIR, ctx.projectKey, choices[index], false)
        : choices[index].dir;
      setCtxWorkdir(ctx, dir);
      setCtxConv(ctx, null);
      await answer(`Ветка: ${branchName(dir)}`);
      await editOrSend(workspaceMenuPayload(getCtx(chatId, threadId)));
    } catch (err) {
      await answer('Не удалось выбрать ветку');
      await tgSend(chatId, threadId, `❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (data === 'ws_new') {
    state.pendingAction[ctx.key] = { type: 'new_worktree', projectKey: ctx.projectKey };
    saveState(state);
    await answer();
    await tgSend(chatId, threadId, '🌿 Введи имя новой ветки, например <code>feature/new-ui</code>. Создам отдельный worktree от свежего <code>origin/main</code>.', {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel_pending' }]] },
    });
    return;
  }

  if (data === 'models') {
    await answer();
    await editOrSend(modelsMenuPayload(ctx));
    return;
  }

  if (data.startsWith('setmodel:')) {
    const modelId = data.slice('setmodel:'.length);
    setCtxModel(ctx, ctx.agentId, modelId);
    await answer(modelId ? `Модель: ${modelId}` : 'Модель по умолчанию');
    await editOrSend(modelsMenuPayload(getCtx(chatId, threadId)));
    return;
  }

  if (data.startsWith('seteffort:')) {
    const level = data.slice('seteffort:'.length);
    setCtxEffort(ctx, ctx.agentId, level);
    await answer(level ? `Effort: ${level}` : 'Effort по умолчанию');
    await editOrSend(modelsMenuPayload(getCtx(chatId, threadId)));
    return;
  }

  if (data === 'agents') {
    await answer();
    await editOrSend(agentsMenuPayload(ctx));
    return;
  }

  if (data.startsWith('agent:')) {
    const id = data.slice('agent:'.length);
    const found = registry.getExact(id);
    if (!found) { await answer('Агент не найден'); return; }
    if (!found.resolvedBin) {
      await answer('Пока не установлен');
      await tgSend(
        chatId,
        threadId,
        `⚪ <b>${escapeHtml(found.name)}</b> ещё не установлен на VPS.\n\nУстановить:\n<pre>${escapeHtml(found.installHint)}</pre>\nПосле установки сразу станет 🟢 (рестарт бота не нужен).`,
        {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🔄 Проверить снова', callback_data: 'agents' }, { text: '⬅️ Меню', callback_data: 'menu' }]] },
        }
      );
      return;
    }
    setCtxAgent(ctx, found.id);
    await answer(`Агент: ${found.name}`);
    await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    return;
  }

  if (data === 'projects') {
    await answer();
    await editOrSend(projectsMenuPayload(ctx));
    return;
  }

  if (data.startsWith('select:')) {
    const key = data.slice('select:'.length);
    if (key !== '_root' && !fs.existsSync(path.join(PROJECTS_DIR, key))) {
      await answer('Папка не найдена');
      return;
    }
    setCtxProject(ctx, key);
    await answer(`Проект: ${getProjectLabel(key)}`);
    await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    return;
  }

  if (data === 'new_project') {
    state.pendingAction[ctx.key] = { type: 'new_project', isForumChat };
    saveState(state);
    await answer();
    await tgSend(
      chatId,
      threadId,
      `➕ Введи имя папки нового проекта (латиница, цифры, <code>-</code> или <code>_</code>), например <code>my-app</code>:${isForumChat ? '\n<i>(Топик для него создам автоматически.)</i>' : ''}`,
      { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel_pending' }]] } }
    );
    return;
  }

  if (data === 'new_topic') {
    if (!isForumChat && !ctx.isTopic) {
      await answer('Топики доступны в группе с темами');
      return;
    }
    state.pendingAction[ctx.key] = {
      type: 'new_topic',
      projectKey: ctx.projectKey,
      agentId: ctx.agentId,
      models: { ...ctx.models },
      efforts: { ...ctx.efforts },
      workdir: getCtxWorkdir(ctx),
    };
    saveState(state);
    await answer();
    await tgSend(
      chatId,
      threadId,
      `➕ Введи название нового топика для проекта <b>${escapeHtml(getProjectLabel(ctx.projectKey))}</b> (например, <code>проект · фича</code>):`,
      { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'cancel_pending' }]] } }
    );
    return;
  }

  if (data === 'quick_topic') {
    if (!isForumChat && !ctx.isTopic) {
      await answer('Доступно в группе с темами');
      return;
    }
    await answer('Создаю временный топик...');
    try {
      const title = nextParallelTopicTitle(chatId, ctx.projectKey);
      const created = await createProjectTopic(chatId, ctx.projectKey, title, {
        agentId: ctx.agentId,
        models: ctx.models,
        efforts: ctx.efforts,
        workdir: getCtxWorkdir(ctx),
        isTemp: true,
      });
      const rows = created.url ? [[{ text: `➡️ Открыть «${created.name}»`, url: created.url }]] : [];
      await tgSend(
        chatId,
        threadId,
        `⚡ Создан временный топик <b>${escapeHtml(created.name)}</b> для <code>${escapeHtml(getProjectLabel(ctx.projectKey))}</code>.\nПереходи туда и пиши задачу — потом удалишь его в 1 тап (история останется в /chats).`,
        { parse_mode: 'HTML', ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) }
      );
    } catch (err) {
      await tgSend(chatId, threadId, `❌ Не удалось создать топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (data === 'topic_close') {
    if (!ctx.isTopic) { await answer('Доступно только внутри топика'); return; }
    try {
      await tg('closeForumTopic', { chat_id: chatId, message_thread_id: threadId });
      ctx.raw.closed = true;
      saveState(state);
      await answer('Топик закрыт');
      await tgSend(chatId, threadId, '🔒 Топик закрыт. Можно открыть снова или удалить (история чата останется в /chats).', {
        reply_markup: {
          inline_keyboard: [[
            { text: '🔓 Открыть', callback_data: 'topic_reopen' },
            { text: '🗑 Удалить топик', callback_data: 'topic_del_ask' },
          ]],
        },
      }).catch(() => {});
    } catch (err) {
      await answer('Не удалось закрыть');
      await tgSend(chatId, threadId, `❌ Не удалось закрыть топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' }).catch(() => {});
    }
    return;
  }

  if (data === 'topic_reopen') {
    if (!ctx.isTopic) { await answer('Доступно только внутри топика'); return; }
    try {
      await tg('reopenForumTopic', { chat_id: chatId, message_thread_id: threadId });
      ctx.raw.closed = false;
      saveState(state);
      await answer('Топик открыт');
      await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    } catch (err) {
      await answer('Не удалось открыть');
      await tgSend(chatId, threadId, `❌ Не удалось открыть топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' }).catch(() => {});
    }
    return;
  }

  if (data === 'topic_del_ask') {
    if (!ctx.isTopic) { await answer('Доступно только внутри топика'); return; }
    await answer();
    const label = getProjectLabel(ctx.projectKey);
    const kind = ctx.isTemp ? 'временный топик' : `основной топик проекта <b>${escapeHtml(label)}</b>`;
    await tgSend(
      chatId,
      threadId,
      `🗑 Удалить этот ${kind}?\n<i>История переписки с агентом не пропадёт и останется доступна в /chats и /history.</i>`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: '🗑 Да, удалить топик', callback_data: 'topic_del_yes' },
            { text: '❌ Отмена', callback_data: 'topic_del_no' },
          ]],
        },
      }
    );
    return;
  }

  if (data === 'topic_del_no') {
    await answer('Отменено');
    await tg('deleteMessage', { chat_id: chatId, message_id: msgId }).catch(() => {});
    return;
  }

  if (data === 'topic_del_yes') {
    if (!ctx.isTopic) { await answer('Доступно только внутри топика'); return; }
    await answer('Удаляю топик...');
    stopJobsInContext(chatId, threadId);
    try {
      await tg('deleteForumTopic', { chat_id: chatId, message_thread_id: threadId });
      delete state.contexts[ctx.key];
      delete state.pendingAction[ctx.key];
      saveState(state);
    } catch (err) {
      await tgSend(
        chatId,
        threadId,
        `❌ Telegram не дал удалить топик: ${escapeHtml(err.message)}\n<i>Проверь, что у бота есть право «Удаление сообщений» / «Управление темами». Можно просто закрыть топик:</i>`,
        {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🔒 Закрыть топик', callback_data: 'topic_close' }]] },
        }
      ).catch(() => {});
    }
    return;
  }

  if (data === 'stop_and_new') {
    const jk = getJobKey(ctx);
    const running = activeJobs.get(jk);
    if (running) running.resetConvOnExit = true;
    const stopped = stopJob(jk, true);
    setCtxConv(ctx, null);
    await answer(stopped ? 'Останавливаю и начинаю новый чат' : 'Новый чат готов');
    const agent = registry.get(ctx.agentId);
    await tgSend(
      chatId,
      threadId,
      stopped
        ? `⏹ Останавливаю текущую задачу и сбрасываю чат в <code>${escapeHtml(getProjectLabel(ctx.projectKey))}</code> · <code>${escapeHtml(agent.shortName)}</code>.\nЧерез пару секунд пиши новую задачу!`
        : `🆕 Начат новый чат в <code>${escapeHtml(getProjectLabel(ctx.projectKey))}</code> · <code>${escapeHtml(agent.shortName)}</code>. Пиши задачу!`,
      { parse_mode: 'HTML' }
    );
    return;
  }

  if (data === 'sync_topics') {
    await answer('Создаю топики...');
    await syncProjectTopics(chatId, threadId);
    return;
  }

  if (data === 'cancel_pending') {
    delete state.pendingAction[ctx.key];
    saveState(state);
    await answer('Отменено');
    await editOrSend(mainMenuPayload(ctx, isForumChat));
    return;
  }

  if (data === 'new_chat') {
    const jk = getJobKey(ctx);
    if (activeJobs.has(jk)) {
      await answer('В этом чате ещё идёт задача');
      const label = getProjectLabel(ctx.projectKey);
      const canFork = isForumChat || ctx.isTopic;
      const rows = canFork
        ? [
          [{ text: '⚡ Создать временный топик', callback_data: 'quick_topic' }],
          [{ text: '✏️ Топик со своим именем', callback_data: 'new_topic' }],
          [{ text: '⏹ Стоп текущую и начать здесь', callback_data: 'stop_and_new' }],
        ]
        : [[{ text: '⏹ Стоп текущую и начать здесь', callback_data: 'stop_and_new' }]];
      await tgSend(
        chatId,
        threadId,
        canFork
          ? `⏳ В этом топике агент ещё занят.\n\nБыструю параллельную задачу можно запустить прямо здесь через <code>/bg задача</code>, а для большой ветки — открыть временный топик:`
          : `⏳ По проекту <b>${escapeHtml(label)}</b> сейчас ещё идёт задача.\nДля быстрой параллельной задачи напиши <code>/bg задача</code> или останови текущую:`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } }
      );
      return;
    }
    setCtxConv(ctx, null);
    await answer('Новый чат готов');
    await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    return;
  }

  if (data === 'chats') {
    await answer();
    await editOrSend(chatsMenuPayload(ctx));
    return;
  }

  if (data.startsWith('conv:')) {
    const convId = data.slice('conv:'.length);
    setCtxConv(ctx, convId);
    await answer('Чат переключён');
    await editOrSend(historyPayload(getCtx(chatId, threadId), 0));
    return;
  }

  if (data.startsWith('pinconv:')) {
    const convId = data.slice('pinconv:'.length);
    setCtxConv(ctx, convId);
    await answer(`📌 Чат #${convId.slice(0, 6)} теперь основной здесь`);
    return;
  }

  if (data.startsWith('histc:')) {
    const rest = data.slice('histc:'.length);
    const lastColon = rest.lastIndexOf(':');
    const convId = lastColon !== -1 ? rest.slice(0, lastColon) : rest;
    const page = lastColon !== -1 ? (Number(rest.slice(lastColon + 1)) || 0) : 0;
    await answer();
    const p = historyPayload(ctx, page, convId);
    if ((cq.message?.text || '').startsWith('📖 История')) {
      await editOrSend(p);
    } else {
      await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    }
    return;
  }

  if (data.startsWith('hf:')) {
    const convId = data.slice('hf:'.length);
    if (!convId) { await answer('Чат не найден'); return; }
    await answer('Готовлю .md...');
    const entries = loadTranscript(convId, DATA_DIR, true);
    if (!entries.length) {
      await tgSend(chatId, threadId, 'История пуста.');
      return;
    }
    const agent = registry.get(ctx.agentId);
    const md = renderHistoryMarkdown(entries, {
      projectLabel: getProjectLabel(ctx.projectKey),
      agentName: agent.name,
      convId,
    });
    const fname = `history-${getProjectLabel(ctx.projectKey).replace(/[^a-zA-Z0-9_-]/g, '_')}-${convId.slice(0, 8)}.md`;
    await tgSendDocument(chatId, threadId, fname, md, `📖 Полная история (${entries.length} сообщ.)`).catch(() => {});
    return;
  }

  if (data.startsWith('hist:')) {
    const page = Number(data.slice('hist:'.length)) || 0;
    await answer();
    await editOrSend(historyPayload(ctx, page));
    return;
  }

  if (data === 'histfile') {
    if (!ctx.convId) { await answer('Чат ещё не начат'); return; }
    await answer('Готовлю .md...');
    const entries = loadTranscript(ctx.convId, DATA_DIR, true);
    if (!entries.length) {
      await tgSend(chatId, threadId, 'История пуста.');
      return;
    }
    const agent = registry.get(ctx.agentId);
    const md = renderHistoryMarkdown(entries, {
      projectLabel: getProjectLabel(ctx.projectKey),
      agentName: agent.name,
      convId: ctx.convId,
    });
    const fname = `history-${getProjectLabel(ctx.projectKey).replace(/[^a-zA-Z0-9_-]/g, '_')}-${ctx.convId.slice(0, 8)}.md`;
    await tgSendDocument(chatId, threadId, fname, md, `📖 Полная история (${entries.length} сообщ.)`).catch(() => {});
    return;
  }

  if (data === 'diff') {
    await answer();
    await editOrSend(diffPayload(ctx));
    return;
  }

  if (data === 'diff_file') {
    await answer('Отправляю diff...');
    const info = getDiffSummary(getProjectDir(ctx.projectKey));
    if (info.isRepo && info.fullDiff.trim()) {
      await tgSendDocument(chatId, threadId, `${getProjectLabel(ctx.projectKey)}.diff`, info.fullDiff, `git diff (${getProjectLabel(ctx.projectKey)})`).catch(() => {});
    }
    return;
  }

  if (data === 'usage') {
    await answer();
    await editOrSend({
      text: usageText(ctx),
      reply_markup: { inline_keyboard: [[{ text: '🔄 Обновить', callback_data: 'usage' }, { text: '⬅️ Меню', callback_data: 'menu' }]] },
    });
    return;
  }

  if (data === 'toggle_notify') {
    state.tmuxNotify = state.tmuxNotify === false;
    saveState(state);
    await answer(state.tmuxNotify ? 'Пуши tmux включены' : 'Пуши tmux выключены');
    await editOrSend(mainMenuPayload(ctx, isForumChat));
    return;
  }

  if (data === 'status') {
    await answer();
    await editOrSend(statusPayload(ctx));
    return;
  }

  if (data.startsWith('par:')) {
    const id = Number(data.slice('par:'.length));
    const found = findQueuedTaskById(id);
    if (!found) { await answer('Задача уже запущена или отменена'); return; }
    const task = found.q.splice(found.idx, 1)[0];
    await answer('Запускаю параллельно здесь...');
    await tg('editMessageText', {
      chat_id: chatId,
      message_id: msgId,
      text: '🔀 Запущено параллельно в этом чате (отдельная сессия).\nЧтобы продолжить её потом — просто сделай Reply на ответ.',
    }).catch(() => {});
    const parallelTask = {
      ...task,
      jobKey: `par:${task.chatId}:${task.threadId}:${task.id}`,
      explicitConvId: null,
      parallelInTopic: true,
      preserveMainConv: true,
      replyToMsgId: task.userMsgId || task.replyToMsgId || null,
    };
    runNextTask(parallelTask).catch((err) => console.error('parallel runNextTask error:', err));
    return;
  }

  if (data.startsWith('fork:')) {
    const id = Number(data.slice('fork:'.length));
    const found = findQueuedTaskById(id);
    if (!found) { await answer('Задача уже запущена или отменена'); return; }
    const task = found.q.splice(found.idx, 1)[0];
    await answer('Создаю временный топик и запускаю...');
    try {
      const title = nextParallelTopicTitle(chatId, task.projectKey, task.displayTitle || task.prompt);
      const created = await createProjectTopic(chatId, task.projectKey, title, {
        agentId: task.agentId,
        models: ctx.models,
        efforts: ctx.efforts,
        workdir: task.workdir,
        isTemp: true,
        silent: true,
      });
      const newCtx = getCtx(chatId, created.threadId);
      const agent = registry.get(newCtx.agentId);
      const preview = (task.displayTitle || task.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      await tgSend(
        chatId,
        created.threadId,
        `⚡ <b>Временный топик</b> · <code>${escapeHtml(getProjectLabel(newCtx.projectKey))}</code> · <code>${escapeHtml(agent.shortName)}</code>\n\n💬 <i>${escapeHtml(preview)}</i>`,
        { parse_mode: 'HTML' }
      ).catch(() => {});

      const linkRows = created.url ? [[{ text: `➡️ Открыть «${created.name}»`, url: created.url }]] : [];
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: `⚡ Перенесено во временный топик <b>${escapeHtml(created.name)}</b>.`,
        parse_mode: 'HTML',
        ...(linkRows.length ? { reply_markup: { inline_keyboard: linkRows } } : {}),
      }).catch(() => {});

      await enqueueTask(newCtx, {
        prompt: task.prompt,
        displayTitle: task.displayTitle,
        audioPath: task.audioPath,
        imagePath: task.imagePath,
        caption: task.caption,
        isForumChat: true,
      });
    } catch (err) {
      found.q.splice(found.idx, 0, task);
      await tgSend(chatId, threadId, `❌ Не удалось создать временный топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' }).catch(() => {});
    }
    return;
  }

  if (data.startsWith('steer:')) {
    const id = Number(data.slice('steer:'.length));
    const found = findQueuedTaskById(id);
    if (!found) { await answer('Задача уже запущена или отменена'); return; }
    if (triggerSteer(found.jobKey, found.task)) {
      await answer('Перебиваю текущий шаг...');
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: '⚡ Прерываю текущий шаг и отправляю эту инструкцию в тот же чат...',
      }).catch(() => {});
    } else {
      await answer('Агент уже освободился');
    }
    return;
  }

  if (data.startsWith('unqueue:')) {
    const id = Number(data.slice('unqueue:'.length));
    const found = findQueuedTaskById(id);
    if (found) {
      found.q.splice(found.idx, 1);
      await answer('Удалено из очереди');
      await tg('editMessageText', { chat_id: chatId, message_id: msgId, text: '❌ Сообщение отменено.' }).catch(() => {});
    } else {
      await answer('Уже выполняется');
    }
    return;
  }

  if (data.startsWith('stopj:')) {
    const jid = Number(data.slice('stopj:'.length));
    const job = findJobById(jid);
    const stopped = job ? stopJob(job.jobKey, true) : false;
    await answer(stopped ? 'Останавливаю...' : 'Задача уже завершилась');
    return;
  }

  if (data === 'stopall') {
    const n = stopAllJobs();
    await answer(n ? `Останавливаю (${n})...` : 'Нет активных задач');
    return;
  }

  await answer();
}

async function handleMessage(msg) {
  if (msg.from?.is_bot) return;
  if (msg.from?.id !== OWNER_ID) {
    console.error(`Blocked message from unauthorized user: ${msg.from?.id} (@${msg.from?.username || ''})`);
    return;
  }
  // Ignore Telegram service messages (topic created/closed/reopened etc.)
  if (!msg.text && !msg.voice && !msg.audio && !msg.photo && !msg.document) return;

  const chatId = msg.chat.id;
  const threadId = getThreadId(msg);
  const isForumChat = Boolean(msg.chat?.is_forum);
  const ctx = getCtx(chatId, threadId);

  // Strip @BotUsername suffix from group commands like /menu@VPScodeBot
  const rawText = (msg.text || '').trim();
  const cmdMatch = rawText.match(/^(\/[a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  const cmd = cmdMatch ? cmdMatch[1].toLowerCase() : '';
  const cmdArg = cmdMatch ? (cmdMatch[2] || '').trim() : '';

  if (cmd === '/start' || cmd === '/menu') {
    delete state.pendingAction[ctx.key];
    saveState(state);
    const p = mainMenuPayload(ctx, isForumChat);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/sync' || cmd === '/setup') {
    await syncProjectTopics(chatId, threadId);
    return;
  }

  if (cmd === '/history') {
    const p = historyPayload(ctx, 0);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/model' || cmd === '/models') {
    const p = modelsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/agent' || cmd === '/agents') {
    const p = agentsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/branch' || cmd === '/branches' || cmd === '/worktree') {
    if (!cmdArg) {
      const p = workspaceMenuPayload(ctx);
      await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
      return;
    }
    try {
      const dir = selectBranch(getProjectDir(ctx.projectKey), PROJECTS_DIR, ctx.projectKey, cmdArg, cmd === '/worktree');
      setCtxWorkdir(ctx, dir);
      setCtxConv(ctx, null);
      await tgSend(chatId, threadId, `🌿 Выбрана <code>${escapeHtml(branchName(dir))}</code>
📁 <code>${escapeHtml(dir)}</code>
💬 Новый чат для этой рабочей папки.`, { parse_mode: 'HTML' });
    } catch (err) {
      await tgSend(chatId, threadId, `❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/projects') {
    const p = projectsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/new') {
    const jk = getJobKey(ctx);
    if (activeJobs.has(jk)) {
      const label = getProjectLabel(ctx.projectKey);
      const canFork = isForumChat || ctx.isTopic;
      const rows = canFork
        ? [
          [{ text: '⚡ Создать временный топик', callback_data: 'quick_topic' }],
          [{ text: '✏️ Топик со своим именем', callback_data: 'new_topic' }],
          [{ text: '⏹ Стоп текущую и начать здесь', callback_data: 'stop_and_new' }],
        ]
        : [[{ text: '⏹ Стоп текущую и начать здесь', callback_data: 'stop_and_new' }]];
      await tgSend(
        chatId,
        threadId,
        canFork
          ? `⏳ В этом топике агент ещё занят.\n\nБыструю параллельную задачу можно запустить прямо здесь через <code>/bg задача</code>, а для большой ветки — открыть временный топик:`
          : `⏳ По проекту <b>${escapeHtml(label)}</b> сейчас ещё идёт задача.\nДля быстрой параллельной задачи напиши <code>/bg задача</code> или останови текущую:`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } }
      );
      return;
    }
    setCtxConv(ctx, null);
    const agent = registry.get(ctx.agentId);
    const dir = getCtxWorkdir(ctx);
    await tgSend(chatId, threadId, `🆕 Новый чат: <code>${escapeHtml(getProjectLabel(ctx.projectKey))}</code> · <code>${escapeHtml(agent.shortName)}</code>
🌿 <code>${escapeHtml(branchName(dir))}</code>
📁 <code>${escapeHtml(dir)}</code>`, { parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/bg' || cmd === '/p') {
    if (!cmdArg) {
      await tgSend(
        chatId,
        threadId,
        '🔀 Использование: <code>/bg твоя задача</code>\nЗапустит отдельный параллельный чат прямо в этом топике, не трогая основной. Продолжить его потом — просто Reply на ответ.',
        { parse_mode: 'HTML' }
      );
      return;
    }
    await enqueueTask(ctx, {
      prompt: cmdArg,
      displayTitle: cmdArg,
      isForumChat,
      userMsgId: msg.message_id,
      jobKeyOverride: `par:${chatId}:${threadId}:${taskSeq}`,
      explicitConvId: null,
      parallelInTopic: true,
      preserveMainConv: true,
      replyToMsgId: msg.message_id,
    });
    return;
  }

  if (cmd === '/parallel' || cmd === '/fork') {
    if (!isForumChat && !ctx.isTopic) {
      await tgSend(chatId, threadId, 'ℹ️ Временные топики работают в группе с темами (Topics). В личке для параллельной задачи используй <code>/bg задача</code>.', { parse_mode: 'HTML' });
      return;
    }
    try {
      const title = cmdArg
        ? `⚡ ${getProjectLabel(ctx.projectKey)} · ${cmdArg}`.slice(0, 128)
        : nextParallelTopicTitle(chatId, ctx.projectKey);
      const created = await createProjectTopic(chatId, ctx.projectKey, title, {
        agentId: ctx.agentId,
        models: ctx.models,
        efforts: ctx.efforts,
        workdir: getCtxWorkdir(ctx),
        isTemp: true,
      });
      const rows = created.url ? [[{ text: `➡️ Открыть «${created.name}»`, url: created.url }]] : [];
      await tgSend(
        chatId,
        threadId,
        `⚡ Создан временный топик <b>${escapeHtml(created.name)}</b> для <code>${escapeHtml(getProjectLabel(ctx.projectKey))}</code>. Переходи туда — потом удалишь в 1 тап!`,
        { parse_mode: 'HTML', ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) }
      );
    } catch (err) {
      await tgSend(chatId, threadId, `❌ Не удалось создать временный топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/close') {
    if (!ctx.isTopic) {
      await tgSend(chatId, threadId, 'ℹ️ Команда /close работает только внутри топика.');
      return;
    }
    try {
      await tg('closeForumTopic', { chat_id: chatId, message_thread_id: threadId });
      ctx.raw.closed = true;
      saveState(state);
      await tgSend(chatId, threadId, '🔒 Топик закрыт.', {
        reply_markup: {
          inline_keyboard: [[
            { text: '🔓 Открыть', callback_data: 'topic_reopen' },
            { text: '🗑 Удалить топик', callback_data: 'topic_del_ask' },
          ]],
        },
      }).catch(() => {});
    } catch (err) {
      await tgSend(chatId, threadId, `❌ Не удалось закрыть топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/deltopic') {
    if (!ctx.isTopic) {
      await tgSend(chatId, threadId, 'ℹ️ Команда /deltopic работает только внутри топика.');
      return;
    }
    stopJobsInContext(chatId, threadId);
    try {
      await tg('deleteForumTopic', { chat_id: chatId, message_thread_id: threadId });
      delete state.contexts[ctx.key];
      delete state.pendingAction[ctx.key];
      saveState(state);
    } catch (err) {
      await tgSend(chatId, threadId, `❌ Не удалось удалить топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/chats') {
    const p = chatsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/diff') {
    const p = diffPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/usage') {
    await tgSend(chatId, threadId, usageText(ctx), {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '📋 Меню', callback_data: 'menu' }]] },
    });
    return;
  }

  if (cmd === '/stop') {
    const mainStopped = stopJob(getJobKey(ctx), true);
    if (mainStopped) {
      await tgSend(chatId, threadId, '⏹ Останавливаю основную задачу в этом чате...');
      return;
    }
    const topicJobs = getJobsInContext(chatId, threadId);
    if (topicJobs.length === 1) {
      stopJob(topicJobs[0].jobKey, true);
      await tgSend(chatId, threadId, '⏹ Останавливаю параллельную задачу в этом чате...');
      return;
    }
    if (topicJobs.length > 1) {
      const rows = topicJobs.map((j) => [{
        text: `⏹ Стоп ${j.convId ? '#' + j.convId.slice(0, 4) : '#' + j.jobId} (${j.latestAction.slice(0, 22)})`,
        callback_data: `stopj:${j.jobId}`,
      }]);
      await tgSend(chatId, threadId, '⚙️ В этом чате идёт несколько параллельных задач. Какую остановить?', {
        reply_markup: { inline_keyboard: rows },
      });
      return;
    }
    await tgSend(chatId, threadId, 'В этом чате сейчас ничего не выполняется.');
    return;
  }

  if (cmd === '/stopall') {
    const n = stopAllJobs();
    await tgSend(chatId, threadId, n ? `🛑 Останавливаю все задачи (${n})...` : 'Нет активных задач.');
    return;
  }

  if (cmd === '/status') {
    const p = statusPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/sh' && cmdArg) {
    await runQuickShell(ctx, cmdArg);
    return;
  }

  if (rawText.startsWith('!') && rawText.length > 1) {
    await runQuickShell(ctx, rawText.slice(1).trim());
    return;
  }

  // Pending interactive flows (new project / new topic)
  const pending = state.pendingAction[ctx.key];
  if (pending && rawText && !rawText.startsWith('/')) {
    if (pending.type === 'new_worktree') {
      delete state.pendingAction[ctx.key];
      saveState(state);
      if (pending.projectKey !== ctx.projectKey) {
        await tgSend(chatId, threadId, '⚠️ Проект изменился. Открой /branch снова.');
        return;
      }
      try {
        const dir = selectBranch(getProjectDir(ctx.projectKey), PROJECTS_DIR, ctx.projectKey, rawText, true);
        setCtxWorkdir(ctx, dir);
        setCtxConv(ctx, null);
        await tgSend(chatId, threadId, `✅ Создана ветка <code>${escapeHtml(branchName(dir))}</code> в отдельном worktree:
<code>${escapeHtml(dir)}</code>
Новый чат будет работать здесь.`, { parse_mode: 'HTML' });
      } catch (err) {
        await tgSend(chatId, threadId, `❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
      }
      return;
    }

    if (pending.type === 'new_project') {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/.test(rawText)) {
        await tgSend(chatId, threadId, '⚠️ Используй только латиницу, цифры, <code>-</code>, <code>_</code> или <code>.</code>. Попробуй ещё раз:', { parse_mode: 'HTML' });
        return;
      }
      const targetDir = path.join(PROJECTS_DIR, rawText);
      fs.mkdirSync(targetDir, { recursive: true });
      delete state.pendingAction[ctx.key];
      saveState(state);

      if (pending.isForumChat) {
        try {
          const created = await createProjectTopic(chatId, rawText);
          await tgSend(chatId, threadId, `✅ Папка <code>${escapeHtml(targetDir)}</code> и топик <b>${escapeHtml(created.name)}</b> созданы!`, { parse_mode: 'HTML' });
          return;
        } catch (err) {
          await tgSend(chatId, threadId, `✅ Папка создана, но не удалось создать топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
        }
      }
      setCtxProject(ctx, rawText);
      const p = mainMenuPayload(getCtx(chatId, threadId), isForumChat);
      await tgSend(chatId, threadId, `✅ Папка <code>${escapeHtml(targetDir)}</code> готова, переключил на проект <b>${escapeHtml(rawText)}</b>.\n\n${p.text}`, { parse_mode: 'HTML', reply_markup: p.reply_markup });
      return;
    }

    if (pending.type === 'new_topic') {
      delete state.pendingAction[ctx.key];
      saveState(state);
      try {
        const title = /^⚡/.test(rawText) ? rawText : `⚡ ${rawText}`;
        const created = await createProjectTopic(chatId, pending.projectKey, title, {
          agentId: pending.agentId,
          models: pending.models,
          efforts: pending.efforts,
          workdir: pending.workdir,
          isTemp: true,
        });
        const rows = created.url ? [[{ text: `➡️ Открыть «${created.name}»`, url: created.url }]] : [];
        await tgSend(chatId, threadId, `⚡ Создан временный топик <b>${escapeHtml(created.name)}</b> для проекта <code>${escapeHtml(getProjectLabel(pending.projectKey))}</code>.`, {
          parse_mode: 'HTML',
          ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
        });
      } catch (err) {
        await tgSend(chatId, threadId, `❌ Не удалось создать топик: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
      }
      return;
    }
  }

  // Reply-to-message session routing (continue any parallel/older chat in this topic by replying to its message)
  const replyOpts = resolveReplyTaskOpts(msg, ctx) || {};
  const mediaParallelOpts = (cap) => {
    if (/^\/(?:bg|p)(?:\s|$)/i.test(cap)) {
      return {
        cleanCaption: cap.replace(/^\/(?:bg|p)\s*/i, '').trim(),
        extra: {
          jobKeyOverride: `par:${chatId}:${threadId}:${taskSeq}`,
          explicitConvId: null,
          parallelInTopic: true,
          preserveMainConv: true,
          replyToMsgId: msg.message_id,
        },
      };
    }
    return { cleanCaption: cap, extra: replyOpts };
  };

  // Explicit steer: /steer <text> or >> <text>
  if (cmd === '/steer' && cmdArg) {
    await enqueueTask(ctx, { prompt: cmdArg, displayTitle: cmdArg, isForumChat, userMsgId: msg.message_id, ...replyOpts }, true);
    return;
  }
  if (rawText.startsWith('>> ')) {
    const steerPrompt = rawText.slice(3).trim();
    if (steerPrompt) await enqueueTask(ctx, { prompt: steerPrompt, displayTitle: steerPrompt, isForumChat, userMsgId: msg.message_id, ...replyOpts }, true);
    return;
  }

  // Voice / audio
  if (msg.voice || msg.audio) {
    const media = msg.voice || msg.audio;
    const ext = msg.voice ? '.ogg' : (path.extname(msg.audio.file_name || '') || '.mp3');
    try {
      const filePath = await downloadTelegramFile(media.file_id, ext);
      const { cleanCaption: caption, extra } = mediaParallelOpts((msg.caption || '').trim());
      const prompt = [
        `Пользователь отправил голосовое сообщение из Telegram (аудиофайл: ${filePath}).`,
        'Обязательно прослушай этот аудиофайл через инструмент чтения файлов.',
        'В первой строке ответа коротко напиши в формате "🎤 <суть услышанного>", а затем сразу выполни запрос пользователя.',
        caption ? `Подпись к сообщению: ${caption}` : '',
      ].filter(Boolean).join('\n');
      await enqueueTask(ctx, {
        prompt,
        audioPath: filePath,
        caption,
        displayTitle: `🎤 ГС${caption ? `: ${caption}` : ''}`,
        isForumChat,
        userMsgId: msg.message_id,
        ...extra,
      });
    } catch (err) {
      await tgSend(chatId, threadId, `❌ Не удалось скачать ГС: ${err.message}`);
    }
    return;
  }

  // Photo
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    try {
      const filePath = await downloadTelegramFile(largest.file_id, '.jpg');
      const { cleanCaption: caption, extra } = mediaParallelOpts((msg.caption || '').trim());
      const prompt = caption
        ? `Пользователь прислал изображение (${filePath}) с запросом:\n${caption}\n\nПосмотри изображение и выполни запрос.`
        : `Пользователь прислал изображение (${filePath}). Посмотри его и опиши, что на нём / чем помочь.`;
      await enqueueTask(ctx, {
        prompt,
        imagePath: filePath,
        displayTitle: `🖼 ${caption || 'Фото'}`,
        isForumChat,
        userMsgId: msg.message_id,
        ...extra,
      });
    } catch (err) {
      await tgSend(chatId, threadId, `❌ Не удалось скачать фото: ${err.message}`);
    }
    return;
  }

  // Document
  if (msg.document) {
    try {
      const filePath = await downloadTelegramFile(
        msg.document.file_id,
        path.extname(msg.document.file_name || '') || '.bin',
        msg.document.file_name || ''
      );
      const { cleanCaption: caption, extra } = mediaParallelOpts((msg.caption || '').trim());
      const prompt = caption
        ? `Пользователь прислал файл (${filePath}) с запросом:\n${caption}\n\nИзучи файл и выполни запрос.`
        : `Пользователь прислал файл (${filePath}). Изучи его содержимое и кратко ответь, что в нём / чем помочь.`;
      await enqueueTask(ctx, {
        prompt,
        displayTitle: `📎 ${msg.document.file_name || 'Файл'}`,
        isForumChat,
        userMsgId: msg.message_id,
        ...extra,
      });
    } catch (err) {
      await tgSend(chatId, threadId, `❌ Не удалось скачать файл: ${err.message}`);
    }
    return;
  }

  // Plain text (also forwards agent slash commands like /plan, /compact, /goal, /boost, /btw)
  if (rawText) {
    await enqueueTask(ctx, { prompt: rawText, displayTitle: rawText, isForumChat, userMsgId: msg.message_id, ...replyOpts });
  }
}

async function setupCommands() {
  try {
    await tg('setMyCommands', {
      commands: [
        { command: 'menu', description: 'Главное меню (проект, агент, модель)' },
        { command: 'bg', description: 'Запустить параллельный чат прямо в этом топике' },
        { command: 'parallel', description: 'Создать временный топик для отдельной ветки' },
        { command: 'deltopic', description: 'Удалить текущий топик (история останется в /chats)' },
        { command: 'sync', description: 'Создать топики под все проекты (в форуме)' },
        { command: 'projects', description: 'Выбрать или создать проект' },
        { command: 'branch', description: 'Выбрать ветку и worktree' },
        { command: 'worktree', description: 'Новый worktree: /worktree имя-ветки' },
        { command: 'agent', description: 'Переключить агента (agy / claude / codex / gemini)' },
        { command: 'model', description: 'Выбрать модель и effort' },
        { command: 'chats', description: 'Чаты проекта (включая tmux/комп)' },
        { command: 'history', description: 'История сообщений текущей сессии' },
        { command: 'new', description: 'Новый чат в текущем проекте/топике' },
        { command: 'diff', description: 'Git status и diff проекта' },
        { command: 'usage', description: 'Статистика токенов' },
        { command: 'steer', description: 'Прервать ход и отправить новую инструкцию' },
        { command: 'stop', description: 'Остановить задачу в этом чате' },
        { command: 'status', description: 'Статус VPS и параллельных задач' },
      ],
    });
  } catch (err) {
    console.error('setMyCommands failed:', err.message);
  }
}

async function pollLoop() {
  await setupCommands();
  const avail = registry.list().filter((a) => a.resolvedBin).map((a) => a.id).join(',');
  console.log(`agy-bot started. Owner=${OWNER_ID}, projects=${PROJECTS_DIR}, agents=[${avail}]`);

  let offset = 0;
  while (true) {
    try {
      const updates = await tg('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.callback_query) {
          handleCallback(u.callback_query).catch((e) => console.error('callback err:', e));
        } else if (u.message) {
          handleMessage(u.message).catch((e) => console.error('message err:', e));
        }
      }
    } catch (err) {
      console.error('poll error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

process.on('SIGTERM', () => {
  stopAllJobs();
  process.exit(0);
});
process.on('SIGINT', () => {
  stopAllJobs();
  process.exit(0);
});

if (WORKER_MODE) {
  // Only the gateway polls Telegram. Each worker receives updates for its own private chat.
  process.on('message', (message) => {
    if (handleGatewayResponse(message)) return;
    if (message?.type !== 'update') return;
    const update = message.update;
    if (update?.message?.from?.id === OWNER_ID && update.message.chat?.id != null &&
        (ADMIN_MODE || (update.message.chat?.type === 'private' && update.message.chat.id === OWNER_ID))) {
      handleMessage(update.message).catch((e) => console.error('message err:', e));
    } else if (update?.callback_query?.from?.id === OWNER_ID &&
        update.callback_query.message?.chat?.id != null &&
        (ADMIN_MODE || (update.callback_query.message.chat.type === 'private' && update.callback_query.message.chat.id === OWNER_ID))) {
      handleCallback(update.callback_query).catch((e) => console.error('callback err:', e));
    }
  });
} else {
  pollLoop();
}
