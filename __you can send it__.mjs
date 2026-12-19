// Generates ONE text file that is a complete, self-contained copy of the Talk app:
// every source file (frontend + backend), every config file, every binary asset as
// base64, plus a restore script. Nothing is read from node_modules.
//
// Run: npm run send:bundle   (or: node "__you can send it__.mjs")
//
// Writes exactly one file:
//   __you can send it__.txt -> code + config + base64 assets + the two tool scripts ~38 MB
//
// Deliberately excluded (cannot be shipped, and are not code):
//   .env                live Gemini / OpenRouter / Tavily keys
//   .data/              your chats (private)
//   node_modules/       third-party dependencies
//   dist/, .aistudio/   build output

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = here;
const OUT_FULL = path.join(projectRoot, '__you can send it__.txt');
const OUT_CODE = path.join(projectRoot, '__you can send it__ (code only).txt');

const TEXT_EXT = new Set([
  '.ts', '.tsx', '.mjs', '.js', '.cjs', '.css', '.html', '.json', '.md', '.rules', '.example',
]);
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.wav', '.m4a', '.pdf',
]);

const SKIP_DIRS = new Set(['node_modules', '.data', 'dist', 'build', '.git', '.aistudio']);
const SKIP_FILES = new Set([
  '.env',
  'package-lock.json.bak',
  'bun.lock',
  'firebase-applet-config.weeee.bak.json',
  'firestore.rules.test.ts',
]);

// The Firebase web config is required for the app to boot. Its apiKey is a browser key
// that already ships inside the client bundle, so it is shipped as-is (not a server secret).
// The live server keys in .env are NOT shipped.
const SECRET_EXCEPTIONS = new Set(['firebase-applet-config.json']);

const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{30,}/,
  /sk-or-v1-[0-9a-f]{32,}/,
  /AAAA[A-Za-z0-9_-]{20,}/,
  /tvly-[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const SECTIONS = [
  {
    title: 'BACKEND',
    note: 'Express server, Gemini/OpenRouter/STT integration, JSON store, URL guard.',
    roots: ['server.ts', 'server'],
  },
  {
    title: 'FRONTEND',
    note: 'React + Electron shell: components, firebase layer, api client, hooks, types, utils, styles.',
    roots: ['src', 'index.html', 'electron'],
  },
  {
    title: 'PROJECT CONFIG',
    note: 'Build/TS/package files, security rules, exact dependency lockfile.',
    roots: [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'vite.config.ts',
      'eslint.config.mjs',
      'metadata.json',
      'README.md',
      'firestore.rules',
      'firebase-blueprint.json',
      'security_spec.md',
      '.env.example',
      'firebase-applet-config.json',
    ],
  },
];

function isSkipped(relative) {
  const name = path.basename(relative);
  if (SKIP_FILES.has(name)) return true;
  if (relative.startsWith('.env') && relative !== '.env.example') return true;
  if (relative.includes('__you can send it__')) return true;
  if (/\.test\.(ts|tsx|js|mjs)$/.test(relative)) return true;
  return false;
}

function walkText(relative, collected) {
  const absolute = path.join(projectRoot, relative);
  if (!fs.existsSync(absolute)) return;
  const stat = fs.statSync(absolute);
  if (stat.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(absolute))) return;
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      walkText(path.join(relative, entry.name), collected);
    }
    return;
  }
  const normalized = relative.replace(/\\/g, '/');
  if (isSkipped(normalized)) return;
  if (!TEXT_EXT.has(path.extname(absolute).toLowerCase())) return;
  if (collected.includes(normalized)) return;
  collected.push(normalized);
}

function walkBinary(relative, collected) {
  const absolute = path.join(projectRoot, relative);
  if (!fs.existsSync(absolute)) return;
  const stat = fs.statSync(absolute);
  if (stat.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(absolute))) return;
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      walkBinary(path.join(relative, entry.name), collected);
    }
    return;
  }
  const normalized = relative.replace(/\\/g, '/');
  if (isSkipped(normalized)) return;
  const ext = path.extname(absolute).toLowerCase();
  // Extensionless files under public/ are images too; a text extension means it was
  // already shipped in a text section.
  if (TEXT_EXT.has(ext)) return;
  if (ext && !BINARY_EXT.has(ext)) return;
  if (collected.includes(normalized)) return;
  collected.push(normalized);
}

const seen = new Set();
const sections = SECTIONS.map((section) => {
  const files = [];
  for (const root of section.roots) walkText(root, files);
  return {
    ...section,
    files: files
      .filter((file) => {
        if (seen.has(file)) return false;
        seen.add(file);
        return true;
      })
      .sort((a, b) => {
        if (a === 'server.ts') return -1;
        if (b === 'server.ts') return 1;
        if (a === 'package.json') return -1;
        if (b === 'package.json') return 1;
        return a.localeCompare(b);
      }),
  };
});

const binaries = [];
walkBinary('public', binaries);
walkBinary('favicon.ico', binaries);
binaries.sort((a, b) => a.localeCompare(b));

const textFiles = sections.flatMap((s) => s.files);
if (textFiles.length === 0) throw new Error('No source files found — refusing to write an empty bundle.');

const divider = '='.repeat(78);
const thin = '-'.repeat(78);
const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);

let textBytes = 0;
const bodies = new Map();
for (const file of textFiles) {
  const absolute = path.join(projectRoot, file);
  const raw = fs.readFileSync(absolute, 'utf8');

  if (!SECRET_EXCEPTIONS.has(file)) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(raw)) {
        throw new Error(`Refusing to bundle ${file}: it looks like it contains a live API key.`);
      }
    }
  }
  textBytes += Buffer.byteLength(raw);
  bodies.set(file, raw.replace(/\r\n/g, '\n').replace(/\n+$/, ''));
}

const binaryMeta = binaries.map((file) => {
  const absolute = path.join(projectRoot, file);
  const buffer = fs.readFileSync(absolute);
  return {
    file,
    bytes: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    base64: buffer.toString('base64'),
  };
});
const binaryBytes = binaryMeta.reduce((sum, b) => sum + b.bytes, 0);

function headerLines() {
  return [
    divider,
    'TALK — STUDY TUTOR · COMPLETE SOURCE (FRONTEND + BACKEND + ASSETS)',
    `Generated: ${stamp}`,
    `Text files: ${textFiles.length}  ·  Binary assets: ${binaryMeta.length}`,
    '',
    'This single file is a full copy of the app. It contains, in order:',
    '  1. REBUILD STEPS   — how to install and run the recreated project',
    '  2. CONTENTS        — every file path in this bundle',
    '  3. BACKEND         — server.ts + server/*.ts',
    '  4. FRONTEND        — src/**, index.html, electron/main.mjs',
    '  5. PROJECT CONFIG  — package.json, package-lock.json, tsconfig, vite, rules',
    '  6. BINARY ASSETS   — every image/font/icon as base64 (byte-exact)',
    '  7. TOOLS           — the restore script + the generator that built this file',
    '',
    'Extract it with tools/bundle-restore.mjs (see REBUILD STEPS). Every text block starts',
    'with "FILE: <relative path>"; every asset block with "FILE-BASE64: <path>" plus its',
    'BYTES and SHA256, so a decoded asset can be proven byte-identical.',
    '',
    'NO third-party dependency code is included: node_modules is replaced by',
    'package.json + package-lock.json, so `npm ci` reproduces the exact dependency tree.',
    '',
    'NOT included (cannot be shipped): .env (your Gemini/OpenRouter/Tavily keys) and',
    '.data/ (your chats). Everything else needed to rebuild the app is here.',
    divider,
    '',
  ];
}

const rebuildSteps = [
  divider,
  '## SECTION: REBUILD STEPS',
  divider,
  '',
  '1. Extract the tools section first (any text editor, or: tail the last blocks of this',
  '   file into tools/bundle-restore.mjs), then decode everything:',
  '   node tools/bundle-restore.mjs "__you can send it__.txt" .',
  '   It writes every "FILE: <path>" block and decodes every "FILE-BASE64:" asset, and',
  '   verifies each asset against its SHA256.',
  '',
  '2. Install dependencies exactly as pinned:',
  '   npm ci',
  '',
  '3. Create .env in the project root (copy .env.example) and fill:',
  '   GEMINI_API_KEY=...        Gemini key (or GEMINI_API_KEYS=a,b,c for failover pool)',
  '   OPENROUTER_API_KEY=...    only needed for the Muse Ember text model',
  '   TAVILY_API_KEY=...        only for the web-search toggle',
  '   APP_URL=http://localhost:3000',
  '',
  '4. Run it:',
  '   npm run electron      # desktop app (starts the Express server on :3000)',
  '   npm run dev           # browser only, served by Vite + Express',
  '',
  '5. Health check: GET http://localhost:3000/api/health  ->  {"ok":true}',
  '',
  'Runtime notes:',
  '  - Node 20+ required (project uses node: imports, tsx, Electron 33+).',
  '  - The Electron profile (chats) lives outside the project: %APPDATA%/... or the',
  '    --user-data-dir passed by electron/main.mjs (D:\\Opencode\\projects\\Apps\\talk-userdata).',
  '  - Chats are stored in IndexedDB inside that profile when signed out, in Firestore',
  '    (users/<uid>/chats) when signed in.',
  '',
  divider,
  '',
];

function contentsLines() {
  const out = [divider, 'CONTENTS', thin];
  for (const section of sections) {
    out.push(`## ${section.title} — ${section.note}`);
    for (const file of section.files) out.push(`   ${file}`);
    out.push('');
  }
  out.push(`## BINARY ASSETS (base64, ${binaryMeta.length} files, ${(binaryBytes / 1024 / 1024).toFixed(1)} MB)`);
  for (const b of binaryMeta) out.push(`   ${b.file}   (${b.bytes} bytes)`);
  out.push('');
  out.push('## TOOLS');
  out.push('   tools/bundle-restore.mjs');
  out.push('   tools/bundle-generator.mjs');
  out.push('');
  out.push('END OF CONTENTS');
  out.push('');
  return out;
}

const lines = [...headerLines(), ...rebuildSteps, ...contentsLines()];

for (const section of sections) {
  if (section.files.length === 0) continue;
  lines.push(divider);
  lines.push(`## SECTION: ${section.title}`);
  lines.push(`## ${section.note}`);
  lines.push(`## Files: ${section.files.length}`);
  lines.push(divider);
  lines.push('');
  for (const file of section.files) {
    lines.push(divider);
    lines.push(`FILE: ${file}`);
    lines.push(divider);
    lines.push('');
    lines.push(bodies.get(file));
    lines.push('');
  }
}

// --- binary assets, base64 ---
const headEnd = lines.length;
lines.push(divider);
lines.push('## SECTION: BINARY ASSETS (BASE64)');
lines.push('## Decode each block below to the exact bytes of the original file.');
lines.push('## Base64 is wrapped at 76 chars; strip whitespace/newlines before decoding.');
lines.push(divider);
lines.push('');

for (const b of binaryMeta) {
  const mime = b.file.endsWith('.png')
    ? 'image/png'
    : b.file.endsWith('.jpg') || b.file.endsWith('.jpeg')
      ? 'image/jpeg'
      : b.file.endsWith('.svg')
        ? 'image/svg+xml'
        : b.file.endsWith('.ico')
          ? 'image/x-icon'
          : 'application/octet-stream';
  lines.push(divider);
  lines.push(`FILE-BASE64: ${b.file}`);
  lines.push(`BYTES: ${b.bytes}`);
  lines.push(`SHA256: ${b.sha256}`);
  lines.push(`MIME: ${mime}`);
  lines.push(divider);
  const wrapped = b.base64.replace(/(.{76})/g, '$1\n');
  lines.push(wrapped);
  lines.push('');
}

// --- tools: the generator and the restore script, so the bundle stays self-sufficient ---
const binaryEnd = lines.length;
const TOOLS = [
  { from: '__you can send it__ (restore).mjs', to: 'tools/bundle-restore.mjs' },
  { from: '__you can send it__.mjs', to: 'tools/bundle-generator.mjs' },
];

lines.push(divider);
lines.push('## SECTION: TOOLS');
lines.push('## Source of the two scripts that built and decode this file. Plain .mjs, no deps.');
lines.push('## bundle-restore.mjs  : node tools/bundle-restore.mjs <bundle.txt> <targetDir>');
lines.push('## bundle-generator.mjs: node tools/bundle-generator.mjs   (rebuilds this bundle)');
lines.push(divider);
lines.push('');

for (const tool of TOOLS) {
  const absolute = path.join(projectRoot, tool.from);
  if (!fs.existsSync(absolute)) continue;
  const body = fs.readFileSync(absolute, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  lines.push(divider);
  lines.push(`FILE: ${tool.to}`);
  lines.push(divider);
  lines.push('');
  lines.push(body);
  lines.push('');
}

lines.push(divider);
lines.push('END OF BUNDLE');
lines.push(divider);
lines.push('');

const full = lines.join('\n');
fs.writeFileSync(OUT_FULL, full);

// --- code-only variant: everything except the base64 payloads --------------------------
// Same text sections and tools, assets replaced by a name/size/sha256 listing. This is the
// file to paste into a chat: ~1.8 MB instead of ~38 MB.
const codeLines = [
  ...lines.slice(0, headEnd),
  divider,
  '## SECTION: BINARY ASSETS (LIST ONLY)',
  '## This is the CODE-ONLY bundle: the assets themselves are not embedded here.',
  '## They are in the full bundle (__you can send it__.txt), same paths, same sha256.',
  '## Restore them from there: node tools/bundle-restore.mjs "__you can send it__.txt" .',
  divider,
  '',
  ...binaryMeta.map((b) => `${b.file}\t${b.bytes} bytes\t${b.sha256}`),
  '',
  ...lines.slice(binaryEnd),
];
const codeOnly = codeLines.join('\n');
fs.writeFileSync(OUT_CODE, codeOnly);

const fmt = (n) => (n / 1024 / 1024).toFixed(2);
console.log(`Wrote ${path.basename(OUT_FULL)} — ${textFiles.length} text + ${binaryMeta.length} base64 assets + ${TOOLS.length} tools, ${fmt(Buffer.byteLength(full))} MB`);
console.log(`Wrote ${path.basename(OUT_CODE)} — ${textFiles.length} text + ${TOOLS.length} tools, ${fmt(Buffer.byteLength(codeOnly))} MB`);
for (const section of sections) console.log(`  ${section.title}: ${section.files.length} files`);
console.log(`  BINARY ASSETS: ${binaryMeta.length} files, ${fmt(binaryBytes)} MB raw`);
