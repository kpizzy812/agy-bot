import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SEARCH_PATH = [
  path.join(process.env.HOME || '/root', '.local', 'bin'),
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
  process.env.PATH || '',
].filter(Boolean).join(':');

export function findBinary(cmd, envOverride) {
  if (envOverride && fs.existsSync(envOverride)) return envOverride;
  if (cmd.includes('/')) return fs.existsSync(cmd) ? cmd : null;
  for (const dir of SEARCH_PATH.split(':')) {
    if (!dir) continue;
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {}
  }
  try {
    const out = execFileSync('which', [cmd], {
      encoding: 'utf8',
      env: { ...process.env, PATH: SEARCH_PATH },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function splitExtraArgs(raw) {
  if (!raw || !raw.trim()) return [];
  return raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((s) => s.replace(/^["']|["']$/g, '')) || [];
}

function formatToolAction(name, params) {
  if (!name) return '🔧 работаю...';
  const p = params || {};
  const cmd = p.CommandLine || p.command || p.cmd;
  if (cmd) return `💻 ${String(cmd).replace(/\s+/g, ' ').slice(0, 65)}`;
  const file = p.AbsolutePath || p.Path || p.TargetFile || p.file_path || p.path;
  if (file) {
    const icon = /write|edit|replace|patch/i.test(name) ? '✏️' : '📖';
    return `${icon} ${path.basename(String(file))}`;
  }
  const q = p.query || p.Query || p.pattern;
  if (q) return `🔎 ${String(q).slice(0, 55)}`;
  return `🔧 ${name}`;
}

let agyModelsCache = { fetchedAt: 0, models: [] };
let codexModelsCache = { fetchedAt: 0, models: [] };

function fetchCodexModels(resolvedBin) {
  if (!resolvedBin) return [];
  const now = Date.now();
  if (codexModelsCache.models.length && now - codexModelsCache.fetchedAt < 5 * 60 * 1000) return codexModelsCache.models;
  try {
    const out = execFileSync(resolvedBin, ['debug', 'models'], {
      encoding: 'utf8', env: { ...process.env, HOME: process.env.HOME || '/root', PATH: SEARCH_PATH },
      timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const data = JSON.parse(out);
    const models = (Array.isArray(data) ? data : data.models || [])
      .filter((m) => m && m.visibility === 'list' && typeof m.slug === 'string')
      .map((m) => ({ id: m.slug, label: typeof m.display_name === 'string' ? m.display_name : m.slug }));
    if (models.length) codexModelsCache = { fetchedAt: now, models };
  } catch {}
  return codexModelsCache.models;
}

function fetchAgyModels(resolvedBin) {
  if (!resolvedBin) return [];
  const now = Date.now();
  if (agyModelsCache.models.length > 0 && now - agyModelsCache.fetchedAt < 10 * 60 * 1000) {
    return agyModelsCache.models;
  }
  try {
    const out = execFileSync(resolvedBin, ['models'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: process.env.HOME || '/root', PATH: SEARCH_PATH },
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = [];
    for (const line of out.split('\n')) {
      const m = line.match(/^([a-z0-9._-]+)\t+(.+)$/i);
      if (m) parsed.push({ id: m[1].trim(), label: m[2].trim() });
    }
    if (parsed.length > 0) {
      agyModelsCache = { fetchedAt: now, models: parsed };
      return parsed;
    }
  } catch {}
  return agyModelsCache.models;
}

export function createAgentRegistry(env = {}, botDir = path.dirname(new URL(import.meta.url).pathname)) {
  const builtin = [
    {
      id: 'agy',
      name: 'Antigravity (agy)',
      shortName: 'agy',
      bin: env.AGY_BIN || 'agy',
      installHint: 'Уже установлен по умолчанию (/root/.local/bin/agy)',
      tmuxCmd: 'agy -c || agy',
      supportsAudio: true,
      supportsImage: true,
      supportsEffort: true,
      listModels(resolvedBin) {
        return fetchAgyModels(resolvedBin);
      },
      buildArgs({ prompt, convId, model, effort }) {
        const args = ['-p', prompt, '--output-format', 'stream-json'];
        if (convId) args.push('--conversation', convId);
        if (model) args.push('--model', model);
        if (effort) args.push('--effort', effort);
        args.push(...splitExtraArgs(env.AGY_EXTRA_ARGS));
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.conversation_id) acc.convId = evt.conversation_id;
        if (evt.event === 'init' && evt.conversation_id) {
          acc.onInit?.(evt.conversation_id);
        } else if (evt.event === 'step_update' && evt.step_update) {
          const su = evt.step_update;
          if (su.step_type === 'tool' && su.state === 'ACTIVE') {
            acc.action = formatToolAction(su.tool_name, su.tool_info?.parameters);
          } else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
            acc.streamed += su.text_delta;
            acc.action = '✍️ Пишу ответ...';
          }
        } else if (evt.event === 'result' && evt.result) {
          const r = evt.result;
          if (r.conversation_id) acc.convId = r.conversation_id;
          if (typeof r.response === 'string') acc.finalText = r.response;
          if (typeof r.duration_seconds === 'number') acc.durationSec = r.duration_seconds;
          acc.status = r.status || 'SUCCESS';
          if (r.usage) {
            acc.usage = {
              input: Number(r.usage.input_tokens || 0),
              output: Number(r.usage.output_tokens || 0),
              thinking: Number(r.usage.thinking_tokens || 0),
              cacheRead: Number(r.usage.cache_read_tokens || 0),
              total: Number(r.usage.total_tokens || 0),
              costUsd: 0,
            };
          }
        }
      },
    },
    {
      id: 'claude',
      name: 'Claude Code',
      shortName: 'claude',
      bin: env.CLAUDE_BIN || 'claude',
      installHint: 'npm install -g @anthropic-ai/claude-code && claude',
      tmuxCmd: 'claude -c || claude',
      supportsAudio: false,
      supportsImage: true,
      supportsEffort: true,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      // Claude Code refuses --dangerously-skip-permissions as root unless told it runs in a sandbox.
      env: { IS_SANDBOX: '1' },
      listModels() {
        return [
          { id: 'sonnet', label: 'Claude Sonnet' },
          { id: 'opus', label: 'Claude Opus' },
          { id: 'haiku', label: 'Claude Haiku' },
        ];
      },
      buildArgs({ prompt, convId, model, effort }) {
        const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
        if (convId) args.push('--resume', convId);
        if (model) args.push('--model', model);
        if (effort) args.push('--effort', effort);
        const extra = splitExtraArgs(env.CLAUDE_EXTRA_ARGS);
        if (extra.length) args.push(...extra);
        else args.push('--dangerously-skip-permissions');
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.session_id) {
          const first = !acc.convId;
          acc.convId = evt.session_id;
          if (first) acc.onInit?.(evt.session_id);
        }
        if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
          for (const block of evt.message.content) {
            if (block.type === 'tool_use') {
              acc.action = formatToolAction(block.name, block.input);
            } else if (block.type === 'text' && typeof block.text === 'string') {
              acc.streamed += (acc.streamed ? '\n' : '') + block.text;
              acc.action = '✍️ Пишу ответ...';
            }
          }
        } else if (evt.type === 'result') {
          if (typeof evt.result === 'string') acc.finalText = evt.result;
          if (typeof evt.duration_ms === 'number') acc.durationSec = evt.duration_ms / 1000;
          acc.status = evt.is_error ? 'ERROR' : 'SUCCESS';
          if (evt.usage) {
            const input = Number(evt.usage.input_tokens || 0);
            const output = Number(evt.usage.output_tokens || 0);
            const cacheRead = Number(evt.usage.cache_read_input_tokens || 0);
            acc.usage = {
              input,
              output,
              thinking: 0,
              cacheRead,
              total: input + output,
              costUsd: Number(evt.total_cost_usd || 0),
            };
          }
        }
      },
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      shortName: 'codex',
      bin: env.CODEX_BIN || 'codex',
      installHint: 'npm install -g @openai/codex && codex login',
      tmuxCmd: 'codex resume --last || codex',
      supportsAudio: false,
      supportsImage: true,
      supportsEffort: false,
      listModels(resolvedBin) {
        return fetchCodexModels(resolvedBin);
      },
      buildArgs({ prompt, convId, imagePath, model }) {
        const args = ['exec'];
        if (convId) args.push('resume', convId);
        args.push(
          '--json', '--skip-git-repo-check',
          '-c', 'sandbox_mode="workspace-write"',
          '-c', 'approval_policy="on-request"',
          '-c', 'approvals_reviewer="auto_review"',
        );
        if (model) args.push('-m', model);
        if (imagePath) args.push('--image', imagePath);
        const extra = splitExtraArgs(env.CODEX_EXTRA_ARGS);
        if (extra.length) args.push(...extra);
        args.push(prompt);
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.type === 'thread.started' && evt.thread_id) {
          acc.convId = evt.thread_id;
          acc.onInit?.(evt.thread_id);
        } else if (evt.type === 'item.started' && evt.item) {
          if (evt.item.type === 'command_execution') {
            acc.action = `💻 ${String(evt.item.command || '').replace(/\s+/g, ' ').slice(0, 65)}`;
          } else if (evt.item.type === 'file_change') {
            acc.action = '✏️ Правлю файлы...';
          } else if (evt.item.type === 'web_search') {
            acc.action = `🌐 ${String(evt.item.query || 'поиск...').slice(0, 55)}`;
          } else if (evt.item.type === 'mcp_tool_call') {
            acc.action = `🔧 ${evt.item.tool || 'mcp'}`;
          }
        } else if (evt.type === 'item.completed' && evt.item) {
          const item = evt.item;
          if (item.type === 'agent_message' || item.type === 'message') {
            let text = '';
            if (typeof item.text === 'string') text = item.text;
            else if (Array.isArray(item.content)) {
              text = item.content.map((c) => c.text || '').filter(Boolean).join('\n');
            }
            if (text) {
              acc.streamed += (acc.streamed ? '\n' : '') + text;
              acc.finalText = text;
              acc.action = '✍️ Пишу ответ...';
            }
          }
        } else if (evt.type === 'turn.failed') {
          acc.status = 'ERROR';
        } else if (evt.type === 'turn.completed') {
          acc.status = 'SUCCESS';
          if (evt.usage) {
            const input = Number(evt.usage.input_tokens || 0);
            const output = Number(evt.usage.output_tokens || 0);
            const cacheRead = Number(evt.usage.cached_input_tokens || 0);
            acc.usage = { input, output, thinking: 0, cacheRead, total: input + output, costUsd: 0 };
          }
        }
      },
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      shortName: 'gemini',
      bin: env.GEMINI_BIN || 'gemini',
      installHint: 'npm install -g @google/gemini-cli && gemini',
      tmuxCmd: 'gemini -r latest || gemini',
      supportsAudio: true,
      supportsImage: true,
      supportsEffort: false,
      listModels() {
        return [
          { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
          { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
        ];
      },
      buildArgs({ prompt, convId, model }) {
        const args = ['-p', prompt, '--output-format', 'stream-json'];
        if (convId) args.push('--resume', convId);
        if (model) args.push('-m', model);
        const extra = splitExtraArgs(env.GEMINI_EXTRA_ARGS);
        if (extra.length) args.push(...extra);
        else args.push('--yolo');
        return args;
      },
      parseLine(line, acc) {
        if (!line.startsWith('{')) return;
        const evt = JSON.parse(line);
        if (evt.session_id) {
          const first = !acc.convId;
          acc.convId = evt.session_id;
          if (first) acc.onInit?.(evt.session_id);
        }
        if (evt.type === 'tool_use') {
          acc.action = formatToolAction(evt.tool_name || evt.name, evt.parameters || evt.input);
        } else if (evt.type === 'message' && evt.role === 'assistant' && typeof evt.content === 'string') {
          acc.streamed += evt.content;
          acc.action = '✍️ Пишу ответ...';
        } else if (evt.type === 'result') {
          if (typeof evt.response === 'string') acc.finalText = evt.response;
          acc.status = evt.status === 'error' ? 'ERROR' : 'SUCCESS';
          if (evt.stats) {
            const input = Number(evt.stats.input_tokens || 0);
            const output = Number(evt.stats.output_tokens || 0);
            acc.usage = { input, output, thinking: 0, cacheRead: 0, total: input + output, costUsd: 0 };
          }
        }
      },
    },
  ];

  // Optional custom agents from agents.custom.json
  const customPath = path.join(botDir, 'agents.custom.json');
  if (fs.existsSync(customPath)) {
    try {
      const customList = JSON.parse(fs.readFileSync(customPath, 'utf8'));
      if (Array.isArray(customList)) {
        for (const item of customList) {
          if (!item?.id || !item?.bin) continue;
          const templateArgs = Array.isArray(item.args) ? item.args : ['-p', '{prompt}'];
          builtin.push({
            id: String(item.id),
            name: String(item.name || item.id),
            shortName: String(item.shortName || item.id),
            bin: String(item.bin),
            installHint: String(item.installHint || `Установи бинарник ${item.bin}`),
            tmuxCmd: String(item.tmuxCmd || item.bin),
            supportsAudio: Boolean(item.supportsAudio),
            supportsImage: item.supportsImage !== false,
            supportsEffort: false,
            listModels() { return Array.isArray(item.models) ? item.models : []; },
            buildArgs({ prompt, convId }) {
              return templateArgs
                .map((a) => String(a).replace('{prompt}', prompt).replace('{convId}', convId || ''))
                .filter((a, idx, arr) => !(a === '' && idx > 0 && /^--?(resume|conversation|session)/.test(arr[idx - 1])));
            },
            parseLine(line, acc) {
              acc.streamed += (acc.streamed ? '\n' : '') + line;
              acc.finalText = acc.streamed;
            },
          });
        }
      }
    } catch (err) {
      console.error('Failed to load agents.custom.json:', err.message);
    }
  }

  const byId = new Map(builtin.map((a) => [a.id, a]));

  return {
    list() {
      return builtin.map((a) => ({
        ...a,
        resolvedBin: findBinary(a.bin),
      }));
    },
    get(id) {
      const a = byId.get(id) || builtin[0];
      return { ...a, resolvedBin: findBinary(a.bin) };
    },
    getExact(id) {
      const a = byId.get(id);
      return a ? { ...a, resolvedBin: findBinary(a.bin) } : null;
    },
  };
}

export { SEARCH_PATH };
