#!/usr/bin/env node
// Operator-run one-time provisioning. Never accepts credentials in Telegram.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [rawId, flag] = process.argv.slice(2);
if (!/^\d{5,15}$/.test(rawId || '') || !Number.isSafeInteger(Number(rawId)) || flag !== '--apply') {
  console.error('Usage: node scripts/provision-user.mjs <numeric-telegram-id> --apply');
  process.exit(2);
}
if (process.getuid?.() !== 0) throw new Error('Run as root on the bot host');
const telegramId = Number(rawId);
const username = `agy${telegramId}`;
const home = `/home/${username}`;
const config = process.env.AGY_USERS_FILE || '/etc/agy-bot/users.json';
const configDir = path.dirname(config);
if (!path.isAbsolute(config)) throw new Error('User map path must be absolute');
if (fs.existsSync(home)) throw new Error('Home already exists; inspect it before provisioning');
try { execFileSync('id', ['-u', username], { stdio: 'ignore' }); throw new Error('OS user already exists'); }
catch (error) { if (error.message === 'OS user already exists') throw error; }
fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
const dirStat = fs.lstatSync(configDir);
if (!dirStat.isDirectory() || dirStat.uid !== 0 || (dirStat.mode & 0o077) !== 0) throw new Error('Config directory must be root-owned and private');
let users = [];
if (fs.existsSync(config)) {
  const stat = fs.lstatSync(config);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) !== 0) throw new Error('Mapping must be a root-owned regular file');
  users = JSON.parse(fs.readFileSync(config, 'utf8'));
  if (!Array.isArray(users)) throw new Error('Mapping must be an array');
}
if (users.some((u) => u.telegramId === telegramId)) throw new Error('Telegram ID is already provisioned');
execFileSync('useradd', ['--system', '--user-group', '--create-home', '--home-dir', home,
  '--shell', '/usr/sbin/nologin', username], { stdio: 'inherit' });
const uid = Number(execFileSync('id', ['-u', username], { encoding: 'utf8' }).trim());
const gid = Number(execFileSync('id', ['-g', username], { encoding: 'utf8' }).trim());
fs.chmodSync(home, 0o700);
const projectRoot = path.join(home, 'projects');
fs.mkdirSync(projectRoot, { mode: 0o700 });
fs.chownSync(projectRoot, uid, gid);
fs.chmodSync(projectRoot, 0o700);
users.push({ telegramId, uid, gid, home, defaultAgent: 'claude' });
const temp = `${config}.${process.pid}.tmp`;
fs.writeFileSync(temp, JSON.stringify(users, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
fs.renameSync(temp, config);
console.log(`Created ${username} (${uid}:${gid}). Install/authenticate their CLI independently, then restart agy-gateway.`);
