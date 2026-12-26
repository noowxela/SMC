#!/usr/bin/env node
// Repo guardrails for this repository. Run from the repo root: node scripts/check-repo.mjs
// Settings live in scripts/check-repo.config.json. Exits 1 and names the offending file on failure.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const cfg = JSON.parse(fs.readFileSync('scripts/check-repo.config.json', 'utf8'));
const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const trackedSet = new Set(tracked);
const errors = [];
const err = (file, msg) => errors.push(`${file}: ${msg}`);
const read = f => fs.readFileSync(f, 'utf8');

// 1. Secrets: never commit .env files (except *.example) or private keys.
if (cfg.secrets !== false) {
  for (const f of tracked) {
    const b = path.basename(f);
    if (/^\.env(\..+)?$/.test(b) && !/\.example$/.test(b)) err(f, 'env file is tracked; only .env.example may be committed (git rm --cached it and rotate the values)');
    if (/\.(pem|p12|pfx|keystore)$/.test(b) && !/example/.test(b)) err(f, 'certificate/private key file is tracked; keep it out of git');
    if (/^(serviceAccount|service-account).*\.json$/.test(b)) err(f, 'service-account JSON is tracked; keep credentials out of git');
    if (!/\.(png|jpe?g|gif|webp|pdf|zip|exe|ico|woff2?|ttf|mp[34]|docx)$/i.test(b) && fs.existsSync(f) && fs.statSync(f).isFile()) {
      const t = read(f);
      if (/-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/.test(t) && !/example/i.test(f)) err(f, 'contains a private key block; remove it and rotate the key');
    }
  }
}

// 2. Files that must stay untracked (e.g. .DS_Store, device-local Obsidian workspace files).
for (const pat of cfg.forbidTracked || []) {
  const re = new RegExp(pat);
  for (const f of tracked) if (re.test(f)) err(f, `matches forbidden pattern ${pat}; run: git rm --cached "${f}"`);
}

// 3. package.json <-> lockfile consistency (catches "edited package.json but forgot to update the lockfile").
for (const dir of cfg.lockSync || []) {
  const pj = path.join(dir, 'package.json');
  const lock = ['package-lock.json', 'npm-shrinkwrap.json'].map(n => path.join(dir, n)).find(f => trackedSet.has(f));
  if (!trackedSet.has(pj)) { err(pj, 'listed in lockSync but not tracked'); continue; }
  if (!lock) { err(dir, 'no tracked package-lock.json; commit the lockfile'); continue; }
  const p = JSON.parse(read(pj));
  const l = JSON.parse(read(lock));
  const root = (l.packages && l.packages['']) || {};
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const a = p[k] || {}, b = root[k] || {};
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[name] !== b[name]) err(lock, `${k}.${name} is ${JSON.stringify(b[name])} but ${pj} says ${JSON.stringify(a[name])}; run npm install in ${dir} and commit ${lock}`);
    }
  }
}

// 4. Relative references in HTML/CSS/JS must point at tracked files (catches broken images/links after renames).
const stripQ = u => { try { u = decodeURIComponent(u); } catch (e) {} return u.split('#')[0].split('?')[0]; };
const isExternal = u => /^([a-z][a-z0-9+.-]*:|\/\/|#|\{\{|<%|\$\{|data:|mailto:|javascript:|tel:)/i.test(u) || u.trim() === '';
function resolveRef(fromFile, ref, baseDir) {
  let u = stripQ(ref);
  if (!u) return null;
  let target = u.startsWith('/') ? path.join(baseDir || '.', u) : path.join(path.dirname(fromFile), u);
  target = path.normalize(target);
  if (u.endsWith('/')) target = path.join(target, 'index.html');
  return target;
}
function existsTracked(t) {
  if (trackedSet.has(t)) return true;
  if (trackedSet.has(path.join(t, 'index.html'))) return true;
  // case-insensitive filesystems hide case mistakes that break on GitHub Pages (Linux)
  return false;
}
for (const rule of cfg.localRefs || []) {
  const files = tracked.filter(f => new RegExp(rule.files).test(f));
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const text = read(f);
    const refs = [];
    if (/\.html?$/i.test(f)) {
      for (const m of text.matchAll(/\b(?:src|href|poster|data-src)\s*=\s*["']([^"']+)["']/gi)) refs.push(m[1]);
      for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) refs.push(m[1]);
    } else if (/\.css$/i.test(f)) {
      for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) refs.push(m[1]);
    }
    for (let ref of refs) {
      ref = ref.trim();
      if (isExternal(ref) || ref.includes('${') || ref.includes("' +") || ref.includes('" +')) continue;
      if ((rule.ignore || []).some(p => new RegExp(p).test(ref))) continue;
      if (/[<>]/.test(ref)) continue; // template markup
      const t = resolveRef(f, ref, rule.baseDir);
      if (t && !existsTracked(t)) err(f, `references "${ref}" but ${t} is not a tracked file (fix the path or add the file; paths are case-sensitive)`);
    }
  }
}

// 5. Markdown relative links and images must resolve to tracked files.
for (const rule of cfg.markdownLinks || []) {
  const files = tracked.filter(f => new RegExp(rule.files).test(f));
  for (const f of files) {
    const text = read(f);
    const refs = [];
    for (const m of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) refs.push(m[1]);
    for (const m of text.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) refs.push(m[1]);
    for (let ref of refs) {
      ref = ref.replace(/^<|>$/g, '');
      if (isExternal(ref)) continue;
      if ((rule.ignore || []).some(p => new RegExp(p).test(ref))) continue;
      const t = resolveRef(f, ref, rule.baseDir);
      if (t && !existsTracked(t) && !tracked.some(x => x.startsWith(t + '/'))) err(f, `links to "${ref}" but ${t} is not tracked (fix the link or restore the file)`);
    }
  }
}

// 6. Repo-specific custom checks (small JS snippets kept in the config's companion file).
if (cfg.custom) {
  const mod = await import(path.resolve(cfg.custom));
  await mod.default({ tracked, trackedSet, err, read, cfg });
}

if (errors.length) {
  console.error(`check-repo: ${errors.length} problem(s)`);
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}
console.log(`check-repo: OK (${tracked.length} tracked files checked)`);
