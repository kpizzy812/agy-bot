import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const AGY_HOME = process.env.HOME || '/root';
const AGY_DB_PATH = path.join(AGY_HOME, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
const AGY_BRAIN_DIR = path.join(AGY_HOME, '.gemini', 'antigravity-cli', 'brain');

export function listExternalAgyChats(projectDir, projectsDir, limit = 10) {
  if (!fs.existsSync(AGY_DB_PATH)) return [];
  let db;
  try {
    db = new DatabaseSync(AGY_DB_PATH, { readOnly: true });
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris
      FROM conversation_summaries
      WHERE parent_conversation_id = '' AND step_count > 0 AND killed = 0
      ORDER BY last_modified_time DESC
      LIMIT 80
    `).all();
    const targetUri = `file://${projectDir}`;
    const matched = [];
    for (const row of rows) {
      let uris = [];
      try { uris = JSON.parse(row.workspace_uris || '[]'); } catch {}
      const matchesProject = uris.includes(targetUri)
        || (projectDir === projectsDir && uris.some((u) => u.startsWith(`file://${projectsDir}`)));
      if (!matchesProject) continue;
      let rawTitle = (row.title || row.preview || '').replace(/\s+/g, ' ').trim();
      if (rawTitle.startsWith('Пользователь отправил голосовое сообщение')) rawTitle = '🎤 Голосовое сообщение';
      else if (rawTitle.startsWith('Пользователь прислал изображение')) rawTitle = '🖼 Изображение';
      matched.push({
        id: row.conversation_id,
        title: rawTitle.slice(0, 38) || row.conversation_id.slice(0, 8),
        steps: Number(row.step_count || 0),
        updatedAt: Date.parse(row.last_modified_time) || 0,
        external: true,
      });
      if (matched.length >= limit) break;
    }
    return matched;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

function cleanUserContent(raw) {
  if (typeof raw !== 'string') return '';
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  let text = m ? m[1] : raw;
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '');
  text = text.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '');
  text = text.replace(/\[SYSTEM NOTE:[^\]]*\]\s*/g, '');
  return text.trim();
}

export function appendLocalTranscript(dataDir, convId, role, text) {
  if (!convId || !text) return;
  try {
    const dir = path.join(dataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeId = String(convId).replace(/[^a-zA-Z0-9._-]/g, '_');
    const line = JSON.stringify({ role, text: String(text), ts: new Date().toISOString() }) + '\n';
    fs.appendFileSync(path.join(dir, `${safeId}.jsonl`), line, { mode: 0o600 });
  } catch {}
}

export function loadTranscript(convId, dataDir, useFull = false) {
  if (!convId) return [];
  const safeId = String(convId).replace(/[^a-zA-Z0-9._-]/g, '_');

  // 1. Prefer Antigravity CLI transcript on disk (includes tmux/PC turns too!)
  const logsDir = path.join(AGY_BRAIN_DIR, safeId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const agyPath = (useFull && fs.existsSync(fullPath)) ? fullPath : (fs.existsSync(compactPath) ? compactPath : null);

  if (agyPath) {
    try {
      const entries = [];
      const lines = fs.readFileSync(agyPath, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT' && typeof obj.content === 'string') {
          const text = cleanUserContent(obj.content);
          if (text) entries.push({ role: 'user', text, ts: obj.created_at || '' });
        } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
          entries.push({ role: 'assistant', text: obj.content.trim(), ts: obj.created_at || '', model: obj.model || '' });
        }
      }
      if (entries.length > 0) return entries;
    } catch {}
  }

  // 2. Fallback to bot's own per-conversation JSONL log (works for claude/codex/gemini too)
  const localPath = path.join(dataDir, 'logs', `${safeId}.jsonl`);
  if (fs.existsSync(localPath)) {
    try {
      const entries = [];
      for (const line of fs.readFileSync(localPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.role && obj.text) entries.push({ role: obj.role, text: String(obj.text), ts: obj.ts || '' });
        } catch {}
      }
      return entries;
    } catch {}
  }

  return [];
}

function fmtShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(11, 16);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderHistoryPage(entries, page = 0, perPage = 6) {
  const total = entries.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));

  // page 0 = most recent messages
  const end = total - safePage * perPage;
  const start = Math.max(0, end - perPage);
  const slice = entries.slice(start, end);

  const blocks = slice.map((e, idx) => {
    const num = start + idx + 1;
    const icon = e.role === 'user' ? '👤 <b>Ты</b>' : '🤖 <b>Агент</b>';
    const tm = fmtShortTime(e.ts);
    const maxBody = e.role === 'user' ? 280 : 420;
    let body = e.text.replace(/\s+\n/g, '\n').trim();
    if (body.length > maxBody) body = body.slice(0, maxBody) + '…';
    return `#${num} ${icon}${tm ? ` <i>(${tm} UTC)</i>` : ''}\n${escapeHtml(body)}`;
  });

  return {
    text: blocks.join('\n\n'),
    page: safePage,
    totalPages,
    total,
    start: total ? start + 1 : 0,
    end,
  };
}

export function renderHistoryMarkdown(entries, { projectLabel, agentName, convId }) {
  const header = [
    `# История чата · ${projectLabel} (${agentName})`,
    `- Conversation ID: \`${convId}\``,
    `- Сообщений: ${entries.length}`,
    `- Выгружено: ${new Date().toISOString()}`,
    '',
    '---',
    '',
  ].join('\n');

  const body = entries.map((e, i) => {
    const who = e.role === 'user' ? '## 👤 Ты' : '## 🤖 Агент';
    const meta = e.ts ? ` *(${e.ts})*` : '';
    return `${who} #${i + 1}${meta}\n\n${e.text}\n`;
  }).join('\n---\n\n');

  return header + body;
}
