import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const gatewayPath = fileURLToPath(new URL('../gateway.mjs', import.meta.url));

test('gateway dispatches trusted owner group updates through IPC without contacting Telegram',
  { skip: process.getuid?.() !== 0 }, async (t) => {
    const fixture = fs.mkdtempSync('/root/agy-gateway-test-');
    const data = path.join(fixture, 'data');
    const envFile = path.join(fixture, '.env');
    const mapFile = path.join(fixture, 'users.json');
    const captured = path.join(fixture, 'sent.json');
    const preload = path.join(fixture, 'mock-fetch.mjs');
    fs.mkdirSync(data, { mode: 0o700 });
    fs.writeFileSync(envFile, 'DEFAULT_AGENT=claude\n', { mode: 0o600 });
    fs.writeFileSync(mapFile, JSON.stringify([
      { telegramId: 123, uid: 0, gid: 0, home: '/root', admin: true, defaultAgent: 'claude' },
    ]), { mode: 0o600 });
    fs.writeFileSync(preload, `import fs from 'node:fs';
let first = true;
globalThis.fetch = async (url, options) => {
  const method = String(url).split('/').at(-1);
  if (method === 'getUpdates') {
    if (first) {
      first = false;
      return Response.json({ ok: true, result: [{ update_id: 42, message: {
        chat: { id: -789, type: 'supergroup', is_forum: true },
        from: { id: 123 }, text: '/start', message_id: 9,
        is_topic_message: true, message_thread_id: 10,
      } }] });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    return Response.json({ ok: true, result: [] });
  }
  if (method === 'sendMessage') {
    fs.writeFileSync(process.env.AGY_TEST_CAPTURE, options.body);
    return Response.json({ ok: true, result: { message_id: 10 } });
  }
  throw new Error('Unexpected request: ' + method);
};\n`, { mode: 0o600 });
    const child = spawn(process.execPath, ['--import', preload, gatewayPath], {
      cwd: fixture,
      env: { BOT_TOKEN: '12345678:FAKE_TEST_TOKEN_NOT_REAL', AGY_USERS_FILE: mapFile,
        AGY_ADMIN_ID: '123', AGY_ADMIN_DATA_DIR: data, AGY_ADMIN_ENV_FILE: envFile,
        AGY_GATEWAY_OFFSET_FILE: path.join(fixture, 'offset.json'), AGY_TEST_CAPTURE: captured },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      fs.rmSync(fixture, { recursive: true, force: true });
    });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    for (let i = 0; i < 100 && !fs.existsSync(captured) && child.exitCode === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(fs.existsSync(captured), errors || 'No Telegram message captured');
    const body = JSON.parse(fs.readFileSync(captured, 'utf8'));
    assert.equal(body.chat_id, -789);
    assert.equal(body.message_thread_id, 10);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fixture, 'offset.json'), 'utf8')).offset, 43);
    assert.ok(fs.existsSync(path.join(data, 'state.json')));
  });
