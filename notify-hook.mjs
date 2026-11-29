#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const BOT_DIR = path.dirname(new URL(import.meta.url).pathname);

function loadEnv(filePath) {
  const env = {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx === -1) continue;
      env[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
    }
  } catch {}
  return env;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(path.join(BOT_DIR, 'data', 'state.json'), 'utf8'));
  } catch {
    return {};
  }
}

async function main() {
  // Never double-notify when agy was launched by the Telegram bot itself
  if (process.env.AGY_BOT_SILENT === '1') {
    process.stdout.write('{}\n');
    return;
  }

  let stdinRaw = '';
  for await (const chunk of process.stdin) stdinRaw += chunk;

  const env = loadEnv(path.join(BOT_DIR, '.env'));
  const token = env.BOT_TOKEN;
  const ownerId = env.OWNER_ID;
  if (!token || !ownerId) {
    process.stdout.write('{}\n');
    return;
  }

  const state = readState();
  if (state.tmuxNotify === false) {
    process.stdout.write('{}\n');
    return;
  }

  let payload = {};
  try {
    payload = JSON.parse(stdinRaw || '{}');
  } catch {}

  const ws = Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]
    ? path.basename(payload.workspacePaths[0])
    : 'VPS';
  const lastInput = typeof payload.lastUserInput === 'string'
    ? payload.lastUserInput.trim().replace(/\s+/g, ' ').slice(0, 140)
    : '';

  const text = lastInput
    ? `🔔 Готов ответ в tmux [${ws}]\n💬 ${lastInput}`
    : `🔔 Готов ответ в tmux [${ws}]`;

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: Number(ownerId),
        text,
        disable_notification: false,
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch {}

  process.stdout.write('{}\n');
}

main().catch(() => {
  process.stdout.write('{}\n');
  process.exit(0);
});
