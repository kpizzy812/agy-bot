import os from 'node:os';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import net from 'node:net';

// The gateway is privileged; workers must be blocked from host-local and private
// services before the first update is delivered. Keep rules when the gateway stops.
const TABLE = 'agy_bot_workers';
const IPV4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '198.18.0.0/15',
  '224.0.0.0/4', '240.0.0.0/4'];
const IPV6 = ['::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8', '::ffff:0:0/96'];

function hostAddresses() {
  const v4 = [];
  const v6 = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const { address, family } of addresses || []) {
      const plain = address.split('%')[0];
      if (family === 'IPv4' && net.isIP(plain) === 4) v4.push(plain);
      if (family === 'IPv6' && net.isIP(plain) === 6) v6.push(plain);
    }
  }
  return { v4, v6 };
}

export function renderWorkerFirewall(uids, addresses = hostAddresses()) {
  if (!Array.isArray(uids) || !uids.length || !uids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error('Firewall requires non-root numeric UIDs');
  }
  const idSet = [...new Set(uids)].sort((a, b) => a - b).join(', ');
  const ip4 = [...new Set([...IPV4, ...addresses.v4])].join(', ');
  const ip6 = [...new Set([...IPV6, ...addresses.v6])].join(', ');
  return `add table inet ${TABLE}\n` +
    `add chain inet ${TABLE} output { type filter hook output priority -10; policy accept; }\n` +
    // This host uses systemd-resolved on 127.0.0.53. DNS gets only port 53.
    `add rule inet ${TABLE} output meta skuid { ${idSet} } ip daddr 127.0.0.53 udp dport 53 accept\n` +
    `add rule inet ${TABLE} output meta skuid { ${idSet} } ip daddr 127.0.0.53 tcp dport 53 accept\n` +
    `add rule inet ${TABLE} output meta skuid { ${idSet} } ip daddr { ${ip4} } reject\n` +
    `add rule inet ${TABLE} output meta skuid { ${idSet} } ip6 daddr { ${ip6} } reject\n`;
}

export function enforceWorkerFirewall(uids, stateFile) {
  // Never unprotect a UID merely because it was removed from users.json. Orphaned
  // processes might still be running. Removing a retired UID is an admin operation.
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(stateFile, 'utf8')).uids; } catch {}
  if (!Array.isArray(previous)) previous = [];
  const all = [...new Set([...uids, ...previous])];
  const ruleFile = renderWorkerFirewall(all);
  let exists = false;
  try { execFileSync('nft', ['list', 'table', 'inet', TABLE], { stdio: 'ignore' }); exists = true; } catch {}
  const script = `${exists ? `delete table inet ${TABLE}\n` : ''}${ruleFile}`;
  const ruleDir = fs.mkdtempSync(`${stateFile}.rules-`);
  const rulePath = `${ruleDir}/firewall.nft`;
  try {
    fs.writeFileSync(rulePath, script, { mode: 0o600 });
    execFileSync('nft', ['-c', '-f', rulePath], { stdio: ['ignore', 'ignore', 'pipe'] });
    const tmp = `${stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ uids: all }), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
    // One nftables transaction: the old restrictions remain if installation fails.
    execFileSync('nft', ['-f', rulePath], { stdio: ['ignore', 'ignore', 'pipe'] });
    return all;
  } finally {
    fs.rmSync(ruleDir, { recursive: true, force: true });
  }
}
