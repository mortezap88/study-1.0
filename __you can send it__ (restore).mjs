// Restores / applies a "__you can send it__.txt" bundle.
//
// Two use cases, same command:
//   1. Rebuild the whole project somewhere from the full bundle (decodes base64 assets too).
//   2. Apply a code-only bundle that another chat (AI Studio, another agent) sent back:
//      every "FILE: <path>" block is written over the matching file in this project.
//
// Run:
//   node "__you can send it__ (restore).mjs" <bundle.txt> [targetDir] [--force]
//
// Defaults: targetDir = current directory. Without --force, existing files that would be
// overwritten are first copied to .bundle-backup/<timestamp>/<relative path>.
//
// Output: lists every file as created / updated / unchanged, verifies sha256 of decoded
// assets, and exits non-zero if a block is malformed or a hash mismatches.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const force = args.includes('--force');
const positional = args.filter((a) => !a.startsWith('--'));
const bundlePath = positional[0];
const targetDir = path.resolve(positional[1] ?? process.cwd());

if (!bundlePath) {
  console.error('Usage: node "__you can send it__ (restore).mjs" <bundle.txt> [targetDir] [--force]');
  process.exit(1);
}
if (!fs.existsSync(bundlePath)) {
  console.error(`Bundle not found: ${bundlePath}`);
  process.exit(1);
}

const divider = '='.repeat(78);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const backupDir = path.join(targetDir, '.bundle-backup', stamp);

const content = fs.readFileSync(bundlePath, 'utf8').replace(/\r\n/g, '\n');

const textBlock = new RegExp(
  `^${divider}\\nFILE: (.+?)\\n${divider}\\n\\n([\\s\\S]*?)(?=\\n${divider}\\n(?:FILE: |FILE-BASE64: |END OF BUNDLE|## ))`,
  'gm'
);
const binaryBlock = new RegExp(
  `^${divider}\\nFILE-BASE64: (.+?)\\nBYTES: (\\d+)\\nSHA256: ([0-9a-f]{64})\\nMIME: (.+?)\\n${divider}\\n\\n?([\\s\\S]*?)(?=\\n${divider}\\n(?:FILE-BASE64: |FILE: |END OF BUNDLE|## ))`,
  'gm'
);

const safeJoin = (relative) => {
  const normalized = relative.replace(/\\/g, '/').replace(/^\/+/, '');
  const absolute = path.resolve(targetDir, normalized);
  if (!absolute.startsWith(path.resolve(targetDir) + path.sep)) {
    throw new Error(`Refusing to write outside the target folder: ${relative}`);
  }
  return absolute;
};

const results = { created: [], updated: [], unchanged: [], restoredAssets: [], failed: [] };

function writeFile(relative, buffer, isBinary) {
  let absolute;
  try {
    absolute = safeJoin(relative);
  } catch (err) {
    results.failed.push(`${relative}: ${err.message}`);
    return;
  }

  fs.mkdirSync(path.dirname(absolute), { recursive: true });

  if (fs.existsSync(absolute)) {
    const existing = fs.readFileSync(absolute);
    if (existing.equals(buffer)) {
      results.unchanged.push(relative);
      return;
    }
    if (!force) {
      const backup = path.join(backupDir, relative.replace(/\\/g, '/'));
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.writeFileSync(backup, existing);
    }
    fs.writeFileSync(absolute, buffer);
    results.updated.push(relative);
    return;
  }

  fs.writeFileSync(absolute, buffer);
  if (isBinary) results.restoredAssets.push(relative);
  else results.created.push(relative);
}

for (const match of content.matchAll(textBlock)) {
  const [, relative, body] = match;
  if (!relative || relative.startsWith('__you can send it__')) continue;
  if (relative.includes('..')) {
    results.failed.push(`${relative}: path traversal blocked`);
    continue;
  }
  const text = body.replace(/\n+$/, '') + '\n';
  writeFile(relative, Buffer.from(text, 'utf8'), false);
}

for (const match of content.matchAll(binaryBlock)) {
  const [, relative, bytesText, sha, , payload] = match;
  if (!relative || relative.includes('..')) {
    results.failed.push(`${relative}: path traversal blocked`);
    continue;
  }
  const buffer = Buffer.from(payload.replace(/\s+/g, ''), 'base64');
  const digest = crypto.createHash('sha256').update(buffer).digest('hex');
  if (digest !== sha || buffer.length !== Number(bytesText)) {
    results.failed.push(`${relative}: hash/size mismatch (expected ${sha.slice(0, 12)}…, got ${digest.slice(0, 12)}…)`);
    continue;
  }
  writeFile(relative, buffer, true);
}

const report = (label, list) => {
  if (list.length === 0) return;
  console.log(`${label} (${list.length}):`);
  for (const item of list) console.log(`  ${item}`);
};

console.log(`Bundle: ${bundlePath}`);
console.log(`Target: ${targetDir}`);
console.log('');
report('created', results.created);
report('updated', results.updated);
report('unchanged', results.unchanged);
report('assets restored', results.restoredAssets);
report('FAILED', results.failed);

if (results.updated.length > 0 && !force) {
  console.log('');
  console.log(`Previous versions backed up to: ${backupDir}`);
}

const changed = results.created.length + results.updated.length + results.restoredAssets.length;
console.log('');
console.log(
  `Done — ${changed} files written, ${results.unchanged.length} already identical, ${results.failed.length} failed.`
);

if (results.failed.length > 0) process.exitCode = 1;
