/**
 * dsh-chatgpt-to-memory — 把 ChatGPT 官方导出变成记忆，并交给 dsh-long-term-memory 落库。
 *
 * v0.2.0 起是**完整链路插件**（不再依赖工作区脚本或定时任务提示词）：
 *   导出触发/等邮件/下载/解压（spawn 自带 weekly.mjs；登录态与代理跟随用户环境）
 *   → 扫描去重（会话 id + 文本归一化）
 *   → LLM 蒸馏（ctx.llm.stream，事实/兴趣/观点 + 置信度/敏感度）
 *   → 合并落库（调用 dsh-long-term-memory 的 memory_import_candidates，单一写入通道）
 *
 * 边界：
 *   1. 不直接写记忆文件；写入只经过 dsh-long-term-memory 的工具。
 *   2. 只读写用户自己的数据：导出目录（默认 D:\ChatGPT-Backups）与工作区 profile/。
 *   3. 网络只发生在用户自己的 Chrome 登录态里；代理跟随用户环境，不写死。
 *   4. 会 spawn 自己的脚本（weekly.mjs）与读取 profile 里的记忆插件，不执行其它命令。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { runWeekly } from './lib/export-run.mjs?v=20261206';
import { distillDataset } from './lib/distill.mjs?v=20261206';
import { mergeCandidates } from './lib/merge.mjs?v=20261206';
import { parseLastJson } from './lib/export-run.mjs?v=20261206';
import { filterByLedger, loadLedger, recordRun, traceLedger, SOURCES } from './lib/ledger.mjs?v=20261206';
import { lookupProvenance, recordProvenance } from './lib/provenance.mjs?v=20261206';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

/** 统一口径的自然语言汇报（两源同一模板：导出/新增/蒸馏/合并/去重/距上次天数）。 */
function importReportText(source, v) {
  const isDs = source === 'deepseek';
  const name = isDs ? 'DeepSeek' : 'ChatGPT';
  const d = v.deepseek || {};
  const exp = v.export || {};
  const scan = v.scan || {};
  const w = v.merge?.written || {};
  const stage = v.stage || 'unknown';
  const fmt = (n) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : null);
  const totConv = isDs ? d.sessions ?? null : scan.conversations ?? exp.conversations ?? null;
  const withUser = isDs ? d.conversations ?? null : scan.conversationsWithUser ?? null;
  const userTurns = isDs ? d.userTurns ?? null : scan.userTurns ?? null;
  const days = isDs ? v.lastImportDays : v.prevDownloadDays;
  const daysText = typeof days === "number" && isFinite(days) ? `，距上次${isDs ? "导入" : "下载"} ${days.toFixed(1)} 天` : "";
  const exportText = totConv != null
    ? `导出 ${fmt(totConv)} 个会话` +
      (withUser != null ? `（其中 ${fmt(withUser)} 个有用户发言` + (userTurns != null ? `，共 ${fmt(userTurns)} 条用户原话` : "") + "）" : "")
    : null;

  if (stage === 'imported') {
    const mb = isDs ? (d.zipBytes ? (d.zipBytes / 1048576).toFixed(1) : null) : exp.sizeMB ?? null;
    const pkg = isDs ? `${mb ?? "?"} MB` : `${exp.zipName || "?"}（${mb ?? "?"} MB）`;
    const newConv = isDs ? d.newConversations : scan.newConversations;
    const newTurns = isDs ? d.newUserTurns : scan.newTurns;
    return textOut(
      `${name} 导入完成：${isDs ? "下载" : "导出"} ${pkg}；` +
        (exportText ? exportText + "；" : "") +
        daysText.replace(/^，/, "") + (daysText ? "；" : "") +
        `新增 ${fmt(newConv) ?? (newConv ?? "?")} 个会话、${fmt(newTurns) ?? (newTurns ?? "?")} 条原话；` +
        `蒸馏出 ${v.distill?.itemCount ?? "?"} 条候选，其中写入 memory ${w.memory ?? "?"} 条、interests ${w.interests ?? "?"} 条、profile ${w.profile ?? "?"} 条；` +
        `待审 ${v.merge?.pending ?? "?"} 条，重复 ${v.merge?.duplicates ?? "?"} 条；` +
        `新标记 ${v.markedTurns ?? 0} 条原话。`,
    );
  }

  if (stage === 'no-new') {
    return textOut(
      `${name} 本次无新会话${daysText}${exportText ? "；" + exportText : ""}，跳过蒸馏。`,
    );
  }
  if (stage === 'no-change') {
    return textOut(`DeepSeek 导出与上次相同（未变化）${daysText}，跳过下载与蒸馏。`);
  }
  if (stage === 'skip') {
    const why = (v.actions || []).slice(-1)[0] || '未满足触发条件';
    return textOut(`${name} 本次不导入：${why}${exportText ? "；" + exportText : ""}；无新增。`);
  }

  const tail = (v.actions || []).length ? `（${(v.actions || []).slice(-1).join("；")}）` : "";
  return textOut(`${name} 本次未完成导入：${stage}${tail}。`);
}

/** 把已成功导入的数据集里的用户原话哈希追加进语料（下次按原话判重，不再靠日期/会话 id） */
function recordDatasetRun(cwd, source, datasetPath) {
  try {
    const ds = JSON.parse(readFileSync(datasetPath, 'utf8'));
    const runId = basename(dirname(datasetPath));
    return recordRun(cwd, source, { runId, datasetPath, conversations: ds.conversations || [] });
  } catch {
    return { added: 0 };
  }
}

function markDatasetImported(cwd, datasetPath, corpusFile) {
  try {
    const ds = JSON.parse(readFileSync(datasetPath, 'utf8'));
    const hashes = new Set();
    for (const c of ds.conversations || []) {
      for (const m of c.messages || []) if (m.role === 'user') hashes.add(hashText(m.text));
    }
    return appendCorpus(corpusFile, hashes);
  } catch {
    return 0;
  }
}

export const name = 'chat-to-memory';
export const inject = ['tools', 'llm'];

const DEFAULT_EXPORT_ROOT = 'D:\\ChatGPT-Backups';
const DEFAULT_CONFIG_FILE = 'distill-config.json';
const MAX_CONVERSATIONS_PER_SCAN = 500;
const ASSISTANT_CONTEXT_CHARS = 100;

/** 默认配置：用户可改，首次运行时由 agent 用向导征询后写入。 */
export function defaultConfig() {
  return {
    version: 1,
    scope: 'facts+interests+viewpoints', // facts-only | facts+interests+viewpoints | everything
    sensitivity: { private: 'detailed-only', restricted: 'pending' },
    writeMode: 'auto-high', // auto-high | all-pending | report-only
    autoWriteLimitPerRun: 'first-import-unlimited',
    distill: { provider: 'default', model: 'default', batchConvs: 35, timeoutMs: 600000 },
    schedule: { afterExport: true, windows: 'auto' },
    git: { enabled: true, commitPerImport: true },
    sources: { chatgptExport: true, deepseekExport: false, dshSessions: false },
  };
}

/** 所有路径都由工作区 cwd 推导，不接受外部绝对路径（防越界）。 */
export function resolvePaths(cwd, exportRoot) {
  const profile = join(resolve(cwd), 'profile');
  return {
    profile,
    inbox: join(profile, 'inbox'),
    runs: join(profile, 'import-runs'),
    configFile: join(profile, DEFAULT_CONFIG_FILE),
    rawCorpus: join(profile, 'raw', 'user-turns.jsonl'),
    exportRoot: exportRoot || DEFAULT_EXPORT_ROOT,
  };
}

export function loadConfig(paths) {
  const base = defaultConfig();
  try {
    const parsed = JSON.parse(readFileSync(paths.configFile, 'utf8'));
    return {
      ...base,
      ...parsed,
      sensitivity: { ...base.sensitivity, ...(parsed.sensitivity || {}) },
      distill: { ...base.distill, ...(parsed.distill || {}) },
      schedule: { ...base.schedule, ...(parsed.schedule || {}) },
      git: { ...base.git, ...(parsed.git || {}) },
      sources: { ...base.sources, ...(parsed.sources || {}) },
    };
  } catch {
    return base;
  }
}

export function saveConfig(paths, config) {
  mkdirSync(paths.profile, { recursive: true });
  let backup = '';
  if (existsSync(paths.configFile)) {
    backup = `${paths.configFile}.bak-${Date.now()}`;
    copyFileSync(paths.configFile, backup);
  }
  writeFileSync(paths.configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { file: paths.configFile, backup };
}

/** 最新导出解压目录：<exportRoot>/extracted/<YYYY-MM-DD>/ */
export function latestExportDir(exportRoot) {
  const base = join(exportRoot, 'extracted');
  if (!existsSync(base)) return null;
  const dirs = readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
    .map((e) => ({ name: e.name, dir: join(base, e.name), mtime: statSync(join(base, e.name)).mtimeMs }))
    .sort((a, b) => (a.name === b.name ? b.mtime - a.mtime : a.name < b.name ? 1 : -1));
  return dirs[0] || null;
}

/** 读导出目录里的 conversations 分片（兼容单文件 conversations.json）。 */
export function readConversations(extractDir) {
  const files = readdirSync(extractDir).filter((f) => /^conversations(-\d+)?\.json$/.test(f)).sort();
  const out = [];
  for (const f of files) {
    try {
      const data = JSON.parse(readFileSync(join(extractDir, f), 'utf8'));
      out.push(...(Array.isArray(data) ? data : Object.values(data)));
    } catch {
      // 单个分片坏了不影响其它分片
    }
  }
  return out;
}

/** 会话里的用户原话（role=user）；assistant 只留很短的上下文，防止喧宾夺主。 */
export function userMessages(conv) {
  const mapping = conv.mapping || {};
  const msgs = [];
  for (const k of Object.keys(mapping)) {
    const m = mapping[k] && mapping[k].message;
    if (!m || !m.author) continue;
    const role = m.author.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const parts = (m.content && m.content.parts) || [];
    let text = parts
      .map((p) => (typeof p === 'string' ? p : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    if (role === 'assistant') text = text.slice(0, ASSISTANT_CONTEXT_CHARS);
    const time = Number(m.create_time);
    msgs.push({ role, at: Number.isFinite(time) ? new Date(time * 1000).toISOString() : null, text });
  }
  return msgs;
}

export function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

/** 读历史已处理语料（profile/raw/user-turns.jsonl）：返回已处理的会话 id 与文本。 */
export function loadProcessed(paths) {
  const convIds = new Set();
  const texts = new Set();
  try {
    const lines = readFileSync(paths.rawCorpus, 'utf8').trim().split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o && o.src === 'chatgpt') {
        if (o.conv) convIds.add(o.conv);
        const n = normalize(o.text);
        if (n) texts.add(n);
      }
    }
  } catch {
    // 没有旧语料就当作全量都是新的
  }
  return { convIds, texts };
}

/**
 * 扫描最新导出：只保留新会话 / 新增消息，产出可蒸馏的数据集。
 * 不写记忆文件；数据集写到 profile/import-runs/<时间戳>/dataset.json。
 */
export function scan(cwd, opts = {}) {
  const paths = resolvePaths(cwd, opts.exportRoot);
  const latest = latestExportDir(paths.exportRoot);
  if (!latest) {
    return {
      ok: false,
      reason: 'no-export',
      paths,
      message: `没有找到导出目录：${join(paths.exportRoot, 'extracted')}`,
    };
  }
  const conversations = readConversations(latest.dir);
  // 原话级去重：以分来源账本为准；老会话后来新增的问答也会被识别
  const ledger = loadLedger(cwd, 'chatgpt');
  const allConvs = conversations.slice(0, MAX_CONVERSATIONS_PER_SCAN).map((conv) => ({
    convId: conv.conversation_id || conv.id || '',
    title: conv.title || '(无标题)',
    updatedAt: conv.update_time || conv.create_time || null,
    messages: userMessages(conv),
  }));
  const userTurns = allConvs.reduce((a, c) => a + c.messages.filter((m) => m.role === 'user').length, 0);
  const filtered = filterByLedger(allConvs, ledger);
  const picked = filtered.conversations;
  const alreadyProcessed = userTurns - filtered.newTurns;

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const runDir = join(paths.runs, stamp);
  const datasetPath = join(runDir, 'dataset.json');
  const reportPath = join(runDir, 'report.json');
  const stats = {
    ok: true,
    exportDir: latest.dir,
    exportDate: latest.name,
    conversations: conversations.length,
    userTurns,
    conversationsWithUser: allConvs.filter((c) => c.messages.some((m) => m.role === 'user' && String(m.text || '').trim())).length,
    alreadyProcessed,
    newConversations: picked.length,
    newTurns: picked.reduce((a, c) => a + c.messages.filter((m) => m.role === 'user').length, 0),
    datasetPath,
    reportPath,
    config: loadConfig(paths),
  };
  if (opts.write !== false) {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(datasetPath, `${JSON.stringify({ conversations: picked }, null, 1)}\n`, 'utf8');
    writeFileSync(
      reportPath,
      `${JSON.stringify(
        { ...stats, generatedAt: new Date().toISOString(), exportedBy: 'dsh-chatgpt-to-memory' },
        null,
        2,
      )}\n`,
      'utf8',
    );
    // 账本在「蒸馏 + 合并成功」后才写（见 import_run / import_deepseek）
  }
  return stats;
}

/** 列出 inbox 候选文件与最近一次扫描报告。 */
export function listArtifacts(paths) {
  const candidates = [];
  try {
    for (const f of readdirSync(paths.inbox)) {
      if (/^candidates-.*\.json$/.test(f)) candidates.push(join(paths.inbox, f));
    }
  } catch {
    // inbox 不存在就当没有
  }
  let lastRun = null;
  try {
    const runs = readdirSync(paths.runs).filter((d) => /^\d{14}$/.test(d)).sort();
    if (runs.length) {
      const dir = join(paths.runs, runs[runs.length - 1]);
      const report = join(dir, 'report.json');
      if (existsSync(report)) lastRun = { dir, report, data: JSON.parse(readFileSync(report, 'utf8')) };
    }
  } catch {
    // 没有 runs 目录就当没有
  }
  return { candidates, lastRun };
}

const textOut = (t) => [{ type: 'text', text: t }];

export function apply(ctx, config = {}) {
  if (!ctx.tools) throw new Error('chat-to-memory: ctx.tools 不可用，工具未注册。');
  const exportRoot = config.exportRoot || DEFAULT_EXPORT_ROOT;
  const workdir = config.workdir || 'D:\\deepseek workspace';
  const distillConfig = {
    provider: config.distill?.provider || 'deepseek-official',
    model: config.distill?.model || '',
    batchConvs: Number(config.distill?.batchConvs) || 20,
  };
  const autoMerge = config.autoMerge !== false;
  const deepseekProfile = config.deepseek?.profile || 'D:\\ChatGPT-Backups\\profile-deepseek';
      const profileDir = process.env.DSH_PROFILE_DIR || join(process.env.DSH_HOME || homedir(), 'profiles', 'desktop');
  const pathsFor = (agent) => resolvePaths(agent?.session?.header?.cwd || config.cwd, exportRoot);

  ctx.tools.register(
    defineTool({
      name: 'import_status',
      description:
        '查看 ChatGPT→记忆 导入链路状态：导出目录、最新导出包、候选文件、上次扫描报告、配置。只读。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) =>
          textOut(
            `导出根目录：${v.exportRoot}\n` +
              `最新导出：${v.latestExport ? `${v.latestExport.date}（${v.latestExport.dir}）` : '(没有)'}\n` +
              `配置：${v.configFile}${v.configExists ? '' : '（未生成，默认值生效）'}\n` +
              `候选文件：${v.artifacts.candidates.length} 个` +
              (v.artifacts.lastRun
                ? `\n上次扫描：${v.artifacts.lastRun.data.exportDate} · 新会话 ${v.artifacts.lastRun.data.newConversations} / 新原话 ${v.artifacts.lastRun.data.newTurns}`
                : '') +
              '\n写入记忆：由 dsh-long-term-memory 的 memory_import_candidates 负责（本插件不写记忆）',
          ),
      },
      async execute(_args, exec) {
        const paths = pathsFor(exec?.agent);
        const latest = latestExportDir(paths.exportRoot);
        return {
          exportRoot: paths.exportRoot,
          latestExport: latest ? { date: latest.name, dir: latest.dir } : null,
          configFile: paths.configFile,
          configExists: existsSync(paths.configFile),
          config: loadConfig(paths),
          artifacts: listArtifacts(paths),
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'import_configure',
      description:
        '读取/修改蒸馏取向配置（distill-config.json）。action=get 读取；action=set 用 patch 合并写入（写前自动备份）。首次运行向导也用它落盘。',
      parameters: {
        action: { type: 'string', required: true, description: "'get' | 'set'" },
        patch: {
          type: 'object',
          additionalProperties: true,
          description: '仅 set：要合并进配置的字段（sensitivity/distill/schedule/git/sources 深合并）',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) =>
          textOut(
            `${v.action === 'get' ? '当前配置' : '已写入'}：${v.file}\n${JSON.stringify(v.config, null, 2)}` +
              (v.backup ? `\n备份：${v.backup}` : ''),
          ),
      },
      async execute(args, exec) {
        const paths = pathsFor(exec?.agent);
        const action = String(args.action || 'get').toLowerCase();
        if (action === 'get') return { action, file: paths.configFile, config: loadConfig(paths) };
        if (action !== 'set') throw new Error(`未知 action：${args.action}（get | set）`);
        const merged = { ...loadConfig(paths), ...(args.patch || {}) };
        const saved = saveConfig(paths, merged);
        return { action, file: saved.file, backup: saved.backup, config: merged };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'import_scan',
      description:
        '扫描最新 ChatGPT 导出包：按会话 id + 消息文本去重，统计新增会话/原话，并把待蒸馏数据集写到 profile/import-runs/<时间戳>/dataset.json（不写记忆文件）。',
      parameters: {
        exportRoot: { type: 'string', description: '可选：覆盖导出根目录（默认 D:\\ChatGPT-Backups）' },
        write: { type: 'boolean', description: '是否写数据集文件，默认 true' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) =>
          textOut(
            v.ok
              ? `导出包：${v.exportDate}（${v.exportDir}）\n会话 ${v.conversations} 个 · 用户原话 ${v.userTurns} 条\n` +
                  `已处理（跳过）：${v.alreadyProcessed} 条\n**新增会话 ${v.newConversations} 个 · 新增原话 ${v.newTurns} 条**\n` +
                  `数据集：${v.datasetPath}\n报告：${v.reportPath}\n` +
                  '下一步：按蒸馏规则产出候选 JSON（profile/inbox/candidates-<日期>.json），再交给 dsh-long-term-memory 的 memory_import_candidates。'
              : `扫描失败：${v.message}`,
          ),
      },
      async execute(args, exec) {
        const cwd = exec?.agent?.session?.header?.cwd;
        return scan(cwd, { exportRoot: args.exportRoot || exportRoot, write: args.write !== false });
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'import_preview',
      description:
        'dry-run 预览：扫描最新导出并返回待蒸馏数据集与蒸馏要求，不产生候选、不写记忆。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) =>
          textOut(
            v.ok
              ? `预览（不写记忆）：\n导出 ${v.exportDate} · 新增会话 ${v.newConversations} / 新增原话 ${v.newTurns}\n数据集：${v.datasetPath}\n\n` +
                  '蒸馏要求：\n· 只把 role=user 当事实来源，assistant 仅作上下文；\n· 禁止职业推断、禁止从问句反推持有、AI 内容不作为事实；\n· 输出 fact / interest / viewpoint 三类，带 confidence 与引句；\n· 高置信（用户明确陈述）方可自动写入，其余转待审。'
              : `预览失败：${v.message}`,
          ),
      },
      async execute(_args, exec) {
        const cwd = exec?.agent?.session?.header?.cwd;
        return scan(cwd, { exportRoot, write: true });
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'import_distill',
      description: '对已有数据集做 LLM 蒸馏（不触发导出）。省略 datasetPath 时取最近一次扫描的数据集；autoMerge 开启时会顺带合并。',
      parameters: { datasetPath: { type: 'string', description: '可选：dataset.json 路径' } },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) =>
          textOut(
            v.error
              ? `蒸馏失败：${v.error}`
              : `蒸馏完成：${v.itemCount} 条候选（${v.batches} 批，跳过 ${v.skippedBatches} 批）\n候选文件：${v.file}` +
                  (v.merged
                    ? `\n合并：${v.merged.ok ? `写入 memory ${v.merged.written?.memory ?? '?'} / interests ${v.merged.written?.interests ?? '?'} / profile ${v.merged.written?.profile ?? '?'} · 待审 ${v.merged.pending ?? '?'}` : `未合并（${v.merged.reason || '未知原因'}）`}`
                    : ''),
          ),
      },
      async execute(args, exec) {
        const cwd = exec?.agent?.session?.header?.cwd || workdir;
        let datasetPath = args.datasetPath;
        if (!datasetPath) {
          const paths = resolvePaths(cwd, exportRoot);
          const { lastRun } = listArtifacts(paths);
          datasetPath = lastRun ? join(lastRun.dir, 'dataset.json') : '';
        }
        if (!datasetPath || !existsSync(datasetPath)) {
          return { error: '没有可用数据集，请先运行 import_scan' };
        }
        const r = await distillDataset(ctx, datasetPath, { workdir: cwd, ...distillConfig });
        const merged = autoMerge ? await mergeCandidates(cwd, r.file) : null;
        // 数据集路径里带来源标记：xxx-deepseek 视为 DeepSeek，否则按 ChatGPT
        const source = /-deepseek/.test(datasetPath) ? 'deepseek' : 'chatgpt';
        const recorded = merged && merged.ok !== false ? recordDatasetRun(cwd, source, datasetPath) : { added: 0 };
        const prov = merged && merged.ok !== false ? recordProvenance(cwd, { source, datasetPath, candidatesFile: r.file, runId: basename(dirname(datasetPath)) }) : { added: 0 };
        return { ...r, merged, ledgerAdded: recorded.added, source };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'import_deepseek',
      description:
        '导入 DeepSeek 网页导出：检查登录态 → 查/触发官方导出 → 等生成 → 下载解压 → 扫描去重 → LLM 蒸馏 → 合并记忆。没有新会话时自动跳过；登录态失效会提示先登录。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) => {
          if (v.stage === 'need-login') {
            return textOut('DeepSeek 登录态失效：请先在专用浏览器窗口登录一次（可用 --show 打开窗口），登录后再调用 import_deepseek。');
          }
          if (v.error) return textOut(`DeepSeek 导入失败（${v.stage}）：${v.error}`);
          return importReportText('deepseek', v);
        },
      },
      async execute(_args, exec) {
        const cwd = exec?.agent?.session?.header?.cwd || workdir;
        let lastImportDays = null;
        try {
          const le = JSON.parse(readFileSync(join(cwd, 'profile', 'imports', 'deepseek', 'last-export.json'), 'utf8'));
          if (le.at) lastImportDays = (Date.now() - Date.parse(le.at)) / 86400000;
        } catch {}
        const script = join(PLUGIN_DIR, 'lib', 'deepseek-import.mjs');
        const env = {
          ...process.env,
          NODE_PATH: [join(profileDir, 'node_modules'), 'D:\\deepseek workspace\\automation\\node_modules', join(PLUGIN_DIR, 'node_modules')].join(';'),
        };
        const r = spawnSync(process.execPath, [script, '--workdir', cwd, '--profile', deepseekProfile], {
          cwd: PLUGIN_DIR,
          env,
          encoding: 'utf8',
          timeout: 30 * 60 * 1000,
          windowsHide: true,
          maxBuffer: 32 * 1024 * 1024,
        });
        const parsed =
          parseLastJson(`${r.stdout || ''}\n${r.stderr || ''}`) || {
            ok: false,
            stage: 'spawn-failed',
            error: `deepseek-import.mjs 退出码 ${r.status}；输出尾部：${`${r.stdout || ''}${r.stderr || ''}`.slice(-500)}`,
          };
        if (parsed.stage === 'need-login') return { ...parsed, lastImportDays };
        if (!parsed.ok || parsed.stage !== 'done') return { ...parsed, lastImportDays };
        if (!parsed.newConversations) return { ...parsed, stage: 'no-new', lastImportDays };
        const d = await distillDataset(ctx, parsed.datasetPath, { workdir: cwd, exportDate: parsed.datasetPath, ...distillConfig });
        const merged = autoMerge ? await mergeCandidates(cwd, d.file) : null;
        const recorded = merged && merged.ok !== false ? recordDatasetRun(cwd, 'deepseek', parsed.datasetPath) : { added: 0 };
        const prov = merged && merged.ok !== false ? recordProvenance(cwd, { source: 'deepseek', datasetPath: parsed.datasetPath, candidatesFile: d.file, runId: basename(dirname(parsed.datasetPath)) }) : { added: 0 };
        const markedTurns = recorded.added;
        return {
          ok: true,
          stage: 'imported',
          deepseek: parsed,
          distill: { itemCount: d.itemCount, batches: d.batches, skippedBatches: d.skippedBatches },
          merge: merged,
          markedTurns,
          candidates: d.file,
          lastImportDays,
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'trace_origin',
      description:
        '回溯原文：按关键词/会话 ID 在分来源账本里查找之前说过的原话（ChatGPT / DeepSeek / DSH 会话）。核对记忆摘要、引用具体事实前查证用。只读。',
      parameters: {
        query: { type: 'string', description: '关键词（与原文做包含匹配）' },
        source: { type: 'string', enum: ['all', 'chatgpt', 'deepseek', 'dsh'], description: '默认 all' },
        convId: { type: 'string', description: '可选：只看某个会话' },
        limit: { type: 'number', description: '最多返回条数，默认 8' },
        memoryText: { type: 'string', description: '可选：记忆条目原文；提供时先按 provenance 精确定位来源会话' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) => {
          if (!v.matches || !v.matches.length) return textOut('账本里没有匹配的原话（可能未导出/未同步）。');
          const rows = v.matches.map((m) => '· [' + m.source + '] ' + (m.at || '时间未知') + ' · ' + (m.title || '(无标题)') + '\n  「' + m.text + '」\n  会话 ' + m.convId + ' · run ' + m.runId);
          return textOut('匹配 ' + v.total + ' 条（显示 ' + v.matches.length + '）：\n' + rows.join('\n'));
        },
      },
      async execute(args, exec) {
        const q = String(args.query || '').trim();
        const limit = Math.max(1, Math.min(50, Number(args.limit) || 8));
        const sources = args.source && args.source !== 'all' ? [args.source] : SOURCES;
        // 记忆条目 → provenance → 会话 → 原文（精确路径，不靠猜关键词）
        if (args.memoryText) {
          for (const cwd0 of [...new Set([exec?.agent?.session?.header?.cwd, workdir, 'D:\\deepseek workspace'].filter(Boolean))]) {
            const hit = lookupProvenance(cwd0, String(args.memoryText));
            if (!hit) continue;
            const scanSources = hit.source ? [hit.source] : SOURCES;
            const out = [];
            for (const src of scanSources) {
              const r = traceLedger(cwd0, src, { convId: hit.convId || undefined, limit: 500 });
              for (const it of r.items) out.push({ source: src, ...it });
            }
            out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
            // 优先只返回候选 quotes 命中的原话；没有 quotes 再退回整会话
            const qs = (hit.quotes || []).map((x) => String(x));
            let matched = out;
            if (qs.length) {
              matched = out.filter((it) => qs.some((q) => String(it.text || '').includes(q) || q.includes(String(it.text || ''))));
            }
            if (!matched.length) matched = out;
            return { ok: true, total: matched.length, provenance: hit, matches: matched.slice(0, limit), scope: qs.length ? 'quotes' : 'conversation' };
          }
          return { ok: true, total: 0, matches: [], note: 'provenance 里没有这条记忆的溯源信息（可能是更早的口述记忆）' };
        }
        // 会话 cwd 与配置工作区都试（账本在工作区 profile 下）
        const cwds = [...new Set([exec?.agent?.session?.header?.cwd, workdir, 'D:\\deepseek workspace'].filter(Boolean))];
        const matches = [];
        let total = 0;
        for (const cwd of cwds) {
          for (const src of sources) {
            if (!['chatgpt', 'deepseek', 'dsh'].includes(src)) continue;
            const r = traceLedger(cwd, src, { convId: args.convId || undefined, q: q || undefined, limit: 500 });
            total += r.total;
            for (const it of r.items) matches.push({ source: src, ...it });
          }
          if (total > 0) break;
        }
        matches.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
        return { ok: true, total, matches: matches.slice(0, limit) };
      },
    }),
  );
  ctx.tools.register(
    defineTool({
      name: 'import_run',
      description:
        '完整链路（插件内完成）：触发导出 → 等邮件 → 下载 → 解压 → 扫描去重 → LLM 蒸馏 → 合并记忆。没有新导出或没有新会话时自动跳过，不报错。',
      parameters: { force: { type: 'boolean', description: '可选：强制触发导出（--force 透传）' } },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_a, v) => {
          if (v.error) return textOut(`导入失败（${v.stage}）：${v.error}`);
          return importReportText('chatgpt', v);
        },
      },
      async execute(args, exec) {
        const cwd = exec?.agent?.session?.header?.cwd || workdir;
        let prevDownloadDays = null;
        try {
          const st = JSON.parse(readFileSync(join(exportRoot, 'state.json'), 'utf8'));
          if (st.lastDownloadedAt) prevDownloadDays = (Date.now() - st.lastDownloadedAt) / 86400000;
        } catch {}
        const exp = runWeekly({ pluginDir: PLUGIN_DIR, force: args.force === true });
        // 即使本窗口没有触发/下载（例如导出已在别的窗口下载完），也扫描一次最新导出：
        // 有新增就直接蒸馏，没有才按 stage 汇报。v1.4.2
        const s = scan(cwd, { exportRoot, write: true });
        if (!s.ok) return { ok: false, stage: s.reason || 'scan-failed', error: String(s.message || '扫描失败') };
        if (!(exp.stage === 'done' || exp.downloaded === true) && !(s.newConversations > 0)) {
          return {
            ok: exp.ok !== false,
            stage: exp.stage || 'unknown',
            actions: exp.actions || [],
            exportDate: s.exportDate,
            scan: s,
            prevDownloadDays,
            ...(exp.error ? { error: String(exp.error) } : {}),
          };
        }
        const exportInfo = {
          zipName: exp.zipPath ? basename(exp.zipPath) : `chatgpt-export-${s.exportDate}.zip`,
          sizeMB: (() => { try { return (statSync(exp.zipPath).size / 1048576).toFixed(1); } catch { return ''; } })(),
          conversations: s.conversations,
        };
        if (s.newConversations === 0) {
          return { ok: true, stage: 'no-new', exportDate: s.exportDate, scan: s, export: exportInfo };
        }
        const d = await distillDataset(ctx, s.datasetPath, { workdir: cwd, exportDate: s.exportDate, ...distillConfig });
        const merged = autoMerge ? await mergeCandidates(cwd, d.file) : null;
        const recorded = merged && merged.ok !== false ? recordDatasetRun(cwd, 'chatgpt', s.datasetPath) : { added: 0 };
        const prov = merged && merged.ok !== false ? recordProvenance(cwd, { source: 'chatgpt', datasetPath: s.datasetPath, candidatesFile: d.file, runId: basename(dirname(s.datasetPath)) }) : { added: 0 };
        return {
          ok: true,
          stage: 'imported',
          export: exportInfo,
          scan: s,
          distill: { itemCount: d.itemCount, batches: d.batches, skippedBatches: d.skippedBatches },
          merge: merged,
          markedTurns: recorded.added,
          candidates: d.file,
          prevDownloadDays,
        };
      },
    }),
  );
}
