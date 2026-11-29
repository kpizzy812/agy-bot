#!/usr/bin/env node
// One Telegram polling connection; one unprivileged bot worker per approved person.
// Run this gateway as root only on a dedicated/trusted server. Workers never see BOT_TOKEN.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { authorizeWorkerRequest, collectFileIds } from './gateway-policy.mjs';
import { enforceWorkerFirewall } from './network-policy.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
function loadBotToken() {
  if (process.env.BOT_TOKEN) return process.env.BOT_TOKEN;
  const envFile = path.join(dir, '.env');
  const line = fs.readFileSync(envFile, 'utf8').split('\n').find((s) => /^\s*BOT_TOKEN\s*=/.test(s));
  return line?.split('=').slice(1).join('=').trim();
}
const token = loadBotToken();
if (!token || !/^\d+:[\w-]+$/.test(token)) throw new Error('Configure BOT_TOKEN in .env or the service environment');
const apiBase = `https://api.telegram.org/bot${token}`;
const fileBase = `https://api.telegram.org/file/bot${token}`;

if (process.getuid?.() !== 0) throw new Error('The gateway must run as root to drop privileges for workers');
// Child processes inherit supplementary groups unless the privileged parent clears them.
process.setgroups([]);
const passwd = fs.readFileSync('/etc/passwd', 'utf8').split('\n').map((line) => line.split(':'));
const usersFile = process.env.AGY_USERS_FILE || path.join(dir, 'users.json');
const configStat = fs.statSync(usersFile);
if (configStat.uid !== 0 || (configStat.mode & 0o077) !== 0) throw new Error('User mapping must be root-owned and not writable by other accounts');
const entries = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
if (!Array.isArray(entries)) throw new Error('Configure users.json as an array');
const users = new Map();
const identities = new Set();
for (const entry of entries) {
  const { telegramId, uid, gid, home } = entry;
  const isAdmin = entry.admin === true;
  const authorizedAdmin = isAdmin && telegramId === Number(process.env.AGY_ADMIN_ID) &&
    uid === 0 && gid === 0 && home === '/root';
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0 || !Number.isSafeInteger(uid) ||
      !Number.isSafeInteger(gid) || typeof home !== 'string' || !path.isAbsolute(home) ||
      ((uid === 0 || gid === 0 || isAdmin) && !authorizedAdmin)) {
    throw new Error('Each user needs a private non-root UID/GID; root requires explicit AGY_ADMIN_ID');
  }
  if (users.has(telegramId) || identities.has(uid)) throw new Error('Duplicate Telegram ID or OS account');
  if (entry.defaultAgent && !['claude', 'agy', 'codex', 'gemini'].includes(entry.defaultAgent)) {
    throw new Error('Unknown default agent');
  }
  const actualHome = fs.realpathSync(home);
  const stat = fs.statSync(actualHome);
  if (!stat.isDirectory() || stat.uid !== uid || stat.gid !== gid || (stat.mode & 0o077) !== 0 ||
      (actualHome === '/root' && !authorizedAdmin) || !fs.statSync(path.join(actualHome, 'projects')).isDirectory()) {
    throw new Error('Each home must belong to the assigned OS user, be mode 0700, and contain projects/');
  }
  const projectRoot = fs.realpathSync(path.join(actualHome, 'projects'));
  const projectStat = fs.statSync(projectRoot);
  const login = passwd.find((fields) => Number(fields[2]) === uid && Number(fields[3]) === gid && fs.realpathSync(fields[5]) === actualHome)?.[0];
  if (!projectRoot.startsWith(actualHome + path.sep) || projectStat.uid !== uid ||
      (!authorizedAdmin && (projectStat.mode & 0o077) !== 0) || !login) {
    throw new Error('Each private project root must be inside the assigned login account home');
  }
  if (authorizedAdmin) {
    for (const key of ['AGY_ADMIN_DATA_DIR', 'AGY_ADMIN_ENV_FILE']) {
      const target = process.env[key];
      if (!target || !path.isAbsolute(target) || !fs.realpathSync(target).startsWith('/root/')) {
        throw new Error(`Trusted admin requires a private ${key} inside /root`);
      }
      const st = fs.statSync(target);
      if (st.uid !== 0 || (st.mode & 0o077) !== 0) throw new Error(`Trusted admin ${key} must be root-owned and private`);
    }
  }
  users.set(telegramId, { telegramId, uid, gid, home: actualHome, login,
    admin: authorizedAdmin, defaultAgent: entry.defaultAgent || (authorizedAdmin ? 'agy' : 'claude') });
  identities.add(uid);
}
const workers = new Map();
const idReplyAt = new Map();
function remember(set, value) {
  set.add(value);
  if (set.size > 2000) set.delete(set.values().next().value);
}
const offsetFile = process.env.AGY_GATEWAY_OFFSET_FILE || '/var/lib/agy-bot-gateway/offset.json';
// Fail closed: worker traffic may not reach host-local services, even if the
// application restarts. The UID list stays restricted after user removal.
const restrictedUids = [...users.values()].filter((user) => !user.admin).map((user) => user.uid);
if (restrictedUids.length) {
  enforceWorkerFirewall(restrictedUids, path.join(path.dirname(offsetFile), 'protected-uids.json'));
}
function readOffset() {
  try { return Number(JSON.parse(fs.readFileSync(offsetFile, 'utf8')).offset) || 0; }
  catch { return 0; }
}
function saveOffset(offset) {
  const tmp = `${offsetFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ offset }), { mode: 0o600 });
  fs.renameSync(tmp, offsetFile);
}

async function telegram(method, data, isUpload = false) {
  let body;
  let headers;
  if (isUpload) {
    if (typeof data.filename !== 'string' || !data.filename || data.filename.length > 200 ||
        typeof data.bytes !== 'string' || data.bytes.length > 65 * 1024 * 1024) {
      throw new Error('Invalid upload');
    }
    const bytes = Buffer.from(data.bytes, 'base64');
    if (!bytes.length || bytes.length > 45 * 1024 * 1024) throw new Error('Upload exceeds 45 MB');
    const form = new FormData();
    form.append('chat_id', String(data.chat_id));
    if (data.message_thread_id != null) form.append('message_thread_id', String(data.message_thread_id));
    if (data.caption) form.append('caption', String(data.caption).slice(0, 1000));
    form.append(method === 'sendPhoto' ? 'photo' : 'document', new Blob([bytes]), path.basename(data.filename));
    body = form;
  } else {
    headers = { 'content-type': 'application/json' };
    body = JSON.stringify(data);
  }
  const res = await fetch(`${apiBase}/${method}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(60000) });
  return res.json();
}

function startWorker(user) {
  const env = {
    HOME: user.home,
    USER: user.login, LOGNAME: user.login,
    PATH: `${user.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    LANG: 'en_US.UTF-8',
    AGY_WORKER_MODE: '1',
    OWNER_ID: String(user.telegramId),
    PROJECTS_DIR: path.join(user.home, 'projects'),
    DEFAULT_AGENT: user.defaultAgent,
    ...(user.admin ? {
      AGY_ADMIN_MODE: '1',
      AGY_BOT_DATA_DIR: process.env.AGY_ADMIN_DATA_DIR,
      AGY_ADMIN_ENV_FILE: process.env.AGY_ADMIN_ENV_FILE,
    } : {}),
  };
  const child = spawn(process.execPath, [path.join(dir, 'bot.mjs')], {
    uid: user.uid, gid: user.gid, cwd: user.home, env,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const worker = { child, files: new Set(), callbacks: new Set(), paths: new Set(), chats: new Set() };
  workers.set(user.telegramId, worker);
  child.stderr.on('data', (bytes) => process.stderr.write(`[worker ${user.telegramId}] ${bytes}`));
  child.on('error', (error) => console.error(`Worker ${user.telegramId} failed: ${error.message}`));
  child.on('exit', (code) => {
    if (workers.get(user.telegramId) === worker) workers.delete(user.telegramId);
    console.error(`Worker ${user.telegramId} exited (${code})`);
  });
  child.on('message', async (message) => {
    if (message?.type !== 'request' || !Number.isSafeInteger(message.id)) return;
    const { method, payload, id } = message;
    try {
      if (!authorizeWorkerRequest(user.telegramId, method, payload, worker.files, worker.callbacks, worker.paths,
        user.admin ? worker.chats : null)) {
        throw new Error('Request not authorized for this user');
      }
      let result;
      if (method === 'downloadFile') {
        const res = await fetch(`${fileBase}/${payload.file_path}`, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(`File download failed: ${res.status}`);
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > 20 * 1024 * 1024) throw new Error('File download exceeds 20 MB');
        result = bytes.toString('base64');
      } else {
        result = await telegram(method, payload, method === 'sendDocument' || method === 'sendPhoto');
        if (method === 'getFile' && result.ok && result.result?.file_path) {
          remember(worker.paths, result.result.file_path);
        }
      }
      if (child.connected) child.send({ type: 'response', id, result });
    } catch (err) {
      if (child.connected) child.send({ type: 'response', id, error: err.message });
    }
  });
  return worker;
}

async function dispatch(update) {
  const message = update.message;
  const callback = update.callback_query;
  const source = message || callback?.message;
  const id = callback?.from?.id || message?.from?.id;
  if (!Number.isSafeInteger(id) || !source?.chat?.id) return;
  const privateChat = source.chat.type === 'private' && source.chat.id === id;
  const user = users.get(id);
  if (!privateChat && !user?.admin) return;
  if (privateChat && (message?.text?.trim() === '/id' || (!user && message?.text?.trim() === '/start'))) {
    const now = Date.now();
    if (now - (idReplyAt.get(id) || 0) > 30000) {
      idReplyAt.set(id, now);
      if (idReplyAt.size > 2000) idReplyAt.delete(idReplyAt.keys().next().value);
      await telegram('sendMessage', { chat_id: id, text: `Ваш Telegram ID: ${id}. Передайте его администратору для подключения.` });
    }
    return;
  }
  if (!user) return;
  const worker = workers.get(id) || startWorker(user);
  if (user.admin) remember(worker.chats, source.chat.id);
  if (message) for (const fileId of collectFileIds(message)) remember(worker.files, fileId);
  if (callback?.id) remember(worker.callbacks, callback.id);
  // Telegram delivers updates serially; worker may handle several tasks concurrently.
  await new Promise((resolve, reject) => worker.child.send({ type: 'update', update }, (err) => err ? reject(err) : resolve()));
}

async function poll() {
  console.log(`Gateway running for ${users.size} approved private users`);
  let offset = readOffset();
  for (;;) {
    try {
      const response = await telegram('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
      if (!response.ok) throw new Error(response.description || 'getUpdates failed');
      for (const update of response.result) {
        await dispatch(update);
        offset = update.update_id + 1;
        saveOffset(offset);
      }
    } catch (err) {
      console.error(`Gateway polling error: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  for (const { child } of workers.values()) child.kill(signal);
  process.exit(0);
});
poll();
