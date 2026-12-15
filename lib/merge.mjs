// 合并候选：调用已安装的 dsh-long-term-memory 插件完成落库（单一写入通道）。
// 定位方式不写死机器路径：优先同层安装（两插件装在同一 node_modules 或同一父目录），
// 其次 DSH_PROFILE_DIR，再其次 DSH_HOME/profiles/*，最后才是常见默认路径。
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export function memoryPluginCandidates() {
  const out = [];
  const add = (p) => {
    if (p && !out.includes(p)) out.push(p);
  };
  // 0) DSH_PROFILE_DIR 明确指定时以其为准（宿主或测试指定了 profile）
  if (process.env.DSH_PROFILE_DIR) {
    add(join(process.env.DSH_PROFILE_DIR, 'node_modules', 'dsh-long-term-memory', 'index.js'));
    return out;
  }
  // 1) 同层：profile/node_modules/<both plugins> 或 D:\dsh-plugins\<both plugins>
  try {
    const here = dirname(fileURLToPath(import.meta.url)); // .../dsh-chat-to-memory/lib
    add(join(here, '..', '..', 'dsh-long-term-memory', 'index.js'));
  } catch {}
  // 2) DSH_PROFILE_DIR
  // 3) DSH_HOME/profiles/*/node_modules/dsh-long-term-memory/index.js
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  for (const base of [home, join(homedir(), '.dsh')]) {
    const profiles = join(base, 'profiles');
    try {
      for (const d of readdirSync(profiles)) add(join(profiles, d, 'node_modules', 'dsh-long-term-memory', 'index.js'));
    } catch {}
  }
  return out;
}

/** @returns {{entry:string, dshHome:string}|null} */
export function resolveMemoryPlugin() {
  for (const entry of memoryPluginCandidates()) {
    if (!existsSync(entry)) continue;
    // entry = .../profiles/<name>/node_modules/dsh-long-term-memory/index.js → dshHome 在其上第四级
    const profileDir = dirname(dirname(dirname(entry)));
    const profilesDir = dirname(profileDir);
    let dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
    try {
      // 如果 entry 位于 <home>/profiles/<name>/node_modules/...，则 home = profilesDir 的父目录
      if (profilesDir.endsWith('profiles')) dshHome = dirname(profilesDir);
    } catch {}
    return { entry, dshHome };
  }
  return null;
}

/**
 * @param {string} cwd 工作区（候选文件应在其 profile/inbox 下）
 * @param {string} candidatesFile
 * @returns {Promise<{ok:boolean, reason?:string, written?:object, pending?:number, duplicates?:number, report?:string}>}
 */
export async function mergeCandidates(cwd, candidatesFile) {
  const found = resolveMemoryPlugin();
  if (!found) return { ok: false, reason: 'memory-plugin-missing', entry: memoryPluginCandidates()[0] };
  const mod = await import(pathToFileURL(found.entry).href);
  const registered = [];
  const fakeCtx = { on: () => {}, tools: { register: (t) => registered.push(t) } };
  mod.apply(fakeCtx, { dshHome: found.dshHome });
  const tool = registered.find((t) => t.name === 'memory_import_candidates');
  if (!tool) return { ok: false, reason: 'tool-missing' };
  const result = await tool.execute({ file: candidatesFile }, { agent: { session: { header: { cwd } } } });
  return {
    ok: true,
    written: result.written,
    pending: result.pending,
    duplicates: result.duplicates,
    skipped: result.skipped,
    report: result.report,
  };
}
