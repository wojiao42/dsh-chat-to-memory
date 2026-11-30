// 给早期记忆回灌 provenance：用账本原文反查记忆条目的来源。
// 方法：对每条记忆文本取 6 字片段，在三个账本里做片段索引匹配；命中最多且有足够覆盖的即为来源。
// 输出：profile/imports/provenance.jsonl 追加（h = 记忆行哈希，runId = backfill-memory）
import fs from 'node:fs';
import path from 'node:path';
import { hashText, loadLedger, SOURCES } from './ledger.mjs';

const WORKDIR = process.argv[2] || 'D:\\deepseek workspace';
const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[。，、！？；：""''（）()\[\]{}<>《》…·.,!?;:'"`~\-—_]/g, '');

// 1) 载入账本，建 6-gram 索引
const entries = [];
for (const src of SOURCES) {
  const { byConv } = loadLedger(WORKDIR, src);
  for (const [convId, arr] of byConv) {
    for (const e of arr) entries.push({ src, convId, text: e.text || '', title: e.title || '', at: e.at || null });
  }
}
const index = new Map(); // gram -> Set(entryIndex)
for (let i = 0; i < entries.length; i++) {
  const t = norm(entries[i].text);
  for (let j = 0; j + 6 <= t.length; j++) {
    const g = t.slice(j, j + 6);
    let set = index.get(g);
    if (!set) index.set(g, (set = new Set()));
    set.add(i);
  }
}

// 2) 读记忆文件
const files = ['MEMORY.md', 'USER-PROFILE.md', 'INTERESTS.md'].map((f) => ({
  name: f,
  path: f === 'MEMORY.md' ? path.join(WORKDIR, '.dsh', 'memory', 'MEMORY.md') : path.join(WORKDIR, 'profile', f),
}));
const provFile = path.join(WORKDIR, 'profile', 'imports', 'provenance.jsonl');
const existing = new Set();
try {
  for (const line of fs.readFileSync(provFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j?.h) existing.add(j.h);
    } catch {}
  }
} catch {}

const out = { files: {}, total: 0, matched: 0, appended: 0 };
const fresh = [];
for (const f of files) {
  if (!fs.existsSync(f.path)) continue;
  const lines = fs.readFileSync(f.path, 'utf8').split('\n');
  let n = 0;
  let m = 0;
  for (const line of lines) {
    const text = line.replace(/^[-*]\s*\[[^\]]*\]\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (text.length < 8) continue;
    n++;
    const t = norm(text);
    if (t.length < 6) continue;
    const counts = new Map();
    for (let j = 0; j + 6 <= t.length; j++) {
      const set = index.get(t.slice(j, j + 6));
      if (!set) continue;
      for (const idx of set) counts.set(idx, (counts.get(idx) || 0) + 1);
    }
    if (!counts.size) continue;
    let best = -1;
    let bestCount = 0;
    for (const [idx, c] of counts) if (c > bestCount) [best, bestCount] = [idx, c];
    const coverage = (bestCount * 6) / t.length;
    if (bestCount < 2 || coverage < 0.15) continue; // 证据不足，不写
    const e = entries[best];
    const h = hashText(text);
    m++;
    out.appended++;
    if (!existing.has(h)) {
      existing.add(h);
      fresh.push({
        h,
        source: e.src,
        convId: e.convId,
        title: e.title,
        at: e.at,
        date: '',
        quotes: [e.text.slice(0, 80)],
        runId: 'backfill-memory',
        datasetPath: '',
        recordedAt: new Date().toISOString(),
        matchConfidence: Number(coverage.toFixed(2)),
        memoryFile: f.name,
        memoryText: text.slice(0, 200),
      });
    }
  }
  out.files[f.name] = { lines: n, matched: m };
  out.total += n;
  out.matched += m;
}

if (fresh.length) {
  fs.appendFileSync(provFile, `${fresh.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');
}
out.provenanceLines = existing.size;
console.log(JSON.stringify(out, null, 2));
