// v2：更宽松的早期记忆 provenance 回灌（4-gram + 置信分级），只补未命中的条目。
import fs from 'node:fs';
import path from 'node:path';
import { hashText, loadLedger, SOURCES } from './ledger.mjs';

const WORKDIR = process.argv[2] || 'D:\\deepseek workspace';
const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[。，、！？；：""''（）()\[\]{}<>《》…·.,!?;:'"`~\-—_]/g, '');

// 账本 + 4-gram 索引
const entries = [];
for (const src of SOURCES) {
  const { byConv } = loadLedger(WORKDIR, src);
  for (const [convId, arr] of byConv) for (const e of arr) entries.push({ src, convId, text: e.text || '', title: e.title || '', at: e.at || null });
}
const N = 4;
const index = new Map();
for (let i = 0; i < entries.length; i++) {
  const t = norm(entries[i].text);
  for (let j = 0; j + N <= t.length; j++) {
    const g = t.slice(j, j + N);
    let set = index.get(g);
    if (!set) index.set(g, (set = new Set()));
    set.add(i);
  }
}

const files = [
  { name: 'MEMORY.md', path: path.join(WORKDIR, '.dsh', 'memory', 'MEMORY.md') },
  { name: 'USER-PROFILE.md', path: path.join(WORKDIR, 'profile', 'USER-PROFILE.md') },
  { name: 'INTERESTS.md', path: path.join(WORKDIR, 'profile', 'INTERESTS.md') },
];
const provFile = path.join(WORKDIR, 'profile', 'imports', 'provenance.jsonl');
const existing = new Set();
const byHash = new Map();
try {
  for (const line of fs.readFileSync(provFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j?.h) {
        existing.add(j.h);
        byHash.set(j.h, j);
      }
    } catch {}
  }
} catch {}

const out = { files: {}, appended: 0, byTier: { high: 0, medium: 0, low: 0 } };
const fresh = [];
for (const f of files) {
  if (!fs.existsSync(f.path)) continue;
  let n = 0;
  let newly = 0;
  for (const line of fs.readFileSync(f.path, 'utf8').split('\n')) {
    const text = line.replace(/^[-*]\s*\[[^\]]*\]\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (text.length < 6) continue;
    const h = hashText(text);
    if (byHash.has(h)) continue; // 已回灌过（严格版）
    const t = norm(text);
    if (t.length < N) continue;
    n++;
    const counts = new Map();
    for (let j = 0; j + N <= t.length; j++) {
      const set = index.get(t.slice(j, j + N));
      if (!set) continue;
      for (const idx of set) counts.set(idx, (counts.get(idx) || 0) + 1);
    }
    if (!counts.size) continue;
    let best = -1;
    let bestCount = 0;
    for (const [idx, c] of counts) if (c > bestCount) [best, bestCount] = [idx, c];
    const coverage = (bestCount * N) / t.length;
    // 宽松口径：至少 2 个 4-gram 命中，且覆盖 >= 8%
    if (bestCount < 2 || coverage < 0.08) continue;
    const tier = coverage >= 0.3 ? 'high' : coverage >= 0.15 ? 'medium' : 'low';
    const e = entries[best];
    out.byTier[tier]++;
    out.appended++;
    newly++;
    byHash.set(h, true);
    fresh.push({
      h,
      source: e.src,
      convId: e.convId,
      title: e.title,
      at: e.at,
      date: '',
      quotes: [e.text.slice(0, 80)],
      runId: 'backfill-memory-v2',
      datasetPath: '',
      recordedAt: new Date().toISOString(),
      matchConfidence: Number(coverage.toFixed(2)),
      matchTier: tier,
      memoryFile: f.name,
      memoryText: text.slice(0, 200),
    });
  }
  out.files[f.name] = { scanned: n, newly };
}

if (fresh.length) fs.appendFileSync(provFile, `${fresh.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');
out.provenanceLines = existing.size + fresh.length;
console.log(JSON.stringify(out, null, 2));
