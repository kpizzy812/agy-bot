import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const botPath = fileURLToPath(new URL('../bot.mjs', import.meta.url));

function requestFor(child, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('No worker request')); }, timeout);
    const onMessage = (message) => {
      if (message.type !== 'request') return;
      cleanup();
      resolve(message);
    };
    const onExit = (code) => { cleanup(); reject(new Error(`Worker exited: ${code}`)); };
    function cleanup() { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); }
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

test('worker uses private per-home state and gateway IPC without bot token', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-worker-test-'));
  const projects = path.join(home, 'projects');
  fs.mkdirSync(projects, { mode: 0o700 });
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, AGY_WORKER_MODE: '1', OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_AGENT: 'claude' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.on('data', (buffer) => { stderr += buffer; });
  const pending = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: 123, type: 'private' }, from: { id: 123 }, text: '/start', message_id: 1 } } });
  const request = await pending;
  assert.equal(request.method, 'sendMessage', stderr);
  assert.equal(request.payload.chat_id, 123);
  assert.equal(fs.existsSync(path.join(home, '.local/share/agy-bot/state.json')), true);
  child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 2 } } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(child.exitCode, null, stderr);
});

test('trusted admin worker retains its personal state and forum chat', { skip: process.getuid?.() !== 0 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-admin-test-'));
  const data = path.join(home, 'data');
  const projects = path.join(home, 'projects');
  fs.mkdirSync(data, { mode: 0o700 });
  fs.mkdirSync(projects, { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.env'), 'DEFAULT_AGENT=claude\n', { mode: 0o600 });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ currentProject: '_root', currentAgent: 'claude' }), { mode: 0o600 });
  const child = spawn(process.execPath, [botPath], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, AGY_WORKER_MODE: '1', AGY_ADMIN_MODE: '1',
      AGY_ADMIN_ENV_FILE: path.join(home, '.env'), AGY_BOT_DATA_DIR: data,
      OWNER_ID: '123', PROJECTS_DIR: projects, DEFAULT_AGENT: 'claude' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const pending = requestFor(child);
  child.send({ type: 'update', update: { message: { chat: { id: -987, type: 'supergroup', is_forum: true },
    from: { id: 123 }, text: '/start', message_id: 1, is_topic_message: true, message_thread_id: 10 } } });
  const request = await pending;
  assert.equal(request.method, 'sendMessage');
  assert.equal(request.payload.chat_id, -987);
  assert.equal(request.payload.message_thread_id, 10);
  assert.equal(fs.existsSync(path.join(data, 'state.json')), true);
  child.send({ type: 'response', id: request.id, result: { ok: true, result: { message_id: 2 } } });
});
