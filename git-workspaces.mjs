import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

function git(cwd, args, timeout = 10000) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function worktreeList(base) {
  try {
    const blocks = git(base, ['worktree', 'list', '--porcelain']).split(/\n\s*\n/);
    return blocks.map((block) => {
      const lines = block.split('\n');
      const dir = lines.find((line) => line.startsWith('worktree '))?.slice(9);
      const ref = lines.find((line) => line.startsWith('branch refs/heads/'));
      if (!dir || !fs.existsSync(dir)) return null;
      return { dir: fs.realpathSync(dir), branch: ref ? ref.slice(18) : '(detached)' };
    }).filter(Boolean);
  } catch { return []; }
}

export function branchName(dir) {
  try { return git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']); }
  catch {
    try { return `detached ${git(dir, ['rev-parse', '--short', 'HEAD'])}`; }
    catch { return '—'; }
  }
}

export function localBranches(base) {
  try { return git(base, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean); }
  catch { return []; }
}

export function registeredWorktree(base, candidate) {
  if (!candidate || typeof candidate !== 'string' || !path.isAbsolute(candidate)) return null;
  try {
    const real = fs.realpathSync(candidate);
    return worktreeList(base).some((item) => item.dir === real) ? real : null;
  } catch { return null; }
}

function validBranch(base, name) {
  if (typeof name !== 'string' || name.length > 100 || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(name)) throw new Error('Неверное имя ветки.');
  try { git(base, ['check-ref-format', '--branch', name]); }
  catch { throw new Error('Git не принимает такое имя ветки.'); }
  return name;
}

function worktreeDestination(projectsDir, projectKey, branch) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(projectKey)) throw new Error('Неверный проект.');
  const parent = path.join(projectsDir, '.agy-worktrees', projectKey);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const slug = branch.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 48);
  return path.join(parent, `${slug}-${randomBytes(3).toString('hex')}`);
}

export function selectBranch(base, projectsDir, projectKey, branch, createNew = false) {
  validBranch(base, branch);
  const listed = worktreeList(base).find((item) => item.branch === branch);
  if (listed) {
    if (createNew) throw new Error(`Ветка уже открыта в ${listed.dir}. Выбери её в списке.`);
    return listed.dir;
  }
  const exists = localBranches(base).includes(branch);
  if (createNew && exists) throw new Error('Такая ветка уже существует. Выбери её в списке.');
  if (!createNew && !exists) throw new Error('Ветка не найдена. Для новой ветки выбери «Новая ветка + worktree».');
  const target = worktreeDestination(projectsDir, projectKey, branch);
  try {
    if (createNew) {
      git(base, ['fetch', 'origin', 'main'], 30000);
      git(base, ['worktree', 'add', '-b', branch, target, 'origin/main'], 30000);
    } else {
      git(base, ['worktree', 'add', target, branch], 30000);
    }
    return fs.realpathSync(target);
  } catch (err) {
    throw new Error(`Не удалось создать worktree: ${String(err.stderr || err.message).trim().slice(-500)}`);
  }
}
