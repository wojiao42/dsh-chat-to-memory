// 触发 ChatGPT 官方数据导出（等价于 设置 → Data controls → Export → 确认）。
// 结果：OpenAI 会把下载链接发到注册邮箱，链接 24 小时内有效。
//
// 关键坑（2026-11-08 实测）：直接点确认会 401
//   {"detail":{"message":"Recent login required","code":"reauth_required"}}
// 网页此时会跳到 auth.openai.com 要求"First, verify it's you"（邮箱验证码重新认证）。
// 所以完整流程是：点 Export → 确认 → 出现验证码页就自动从 Gmail 取码并提交 → 回到设置页
// → 再点一次 Export → 确认 → 拿到 200 {"status":"queued"}。
// 只有拿到 2xx 才算真的提交成功（之前只点按钮的版本会误报成功）。
//
// 用法：
//   node export.mjs            只点 Export 并打印弹窗内容，不确认（安全演练）
//   node export.mjs --yes      真正确认导出（含自动重新认证）
import fs from 'node:fs';
import path from 'node:path';
import { launch, sessionState, maskEmail, logLine, LOG_DIR } from './lib/browser.mjs';
import * as gw from './lib/gmailweb.mjs';

const confirm = process.argv.includes('--yes');
const ctx = await launch({ headless: false });
const page = ctx.pages()[0] ?? (await ctx.newPage());
const result = { startedAt: new Date().toISOString(), confirmed: false, ok: false, step: 'start' };
const apiHits = [];
page.on('response', async (res) => {
  const u = res.url();
  if (/estuary|export/i.test(u)) {
    let body = '';
    try { body = (await res.text()).slice(0, 300); } catch {}
    apiHits.push({ url: u.slice(0, 240), status: res.status(), body });
  }
});
const sleep = (ms) => page.waitForTimeout(ms);

  /** 是否真正的导出接口成功响应：/backend-api/accounts/data_export 且返回 JSON（HTML 页面不算）。 */
  const isQueuedExport = (h) =>
    /\/backend-api\/accounts\/data_export(\?|$)/.test(h.url) && h.status >= 200 && h.status < 300 && /^\s*[{[]/.test(String(h.body || '').trim());
const bodyText = (n = 600) =>
  page.evaluate((len) => (document.body.innerText || '').replace(/\n{2,}/g, '\n').slice(0, len), n).catch(() => '');

async function waitCf(ms = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const title = await page.title().catch(() => '');
    if (title && !/just a moment|attention required|security verification/i.test(title)) return true;
    await sleep(1500);
  }
  return false;
}

async function dumpDialogs(tag) {
  const d = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'));
    return nodes.map((n) => ({
      text: (n.innerText || '').slice(0, 600),
      buttons: Array.from(n.querySelectorAll('button,[role="button"]')).map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean),
    }));
  });
  const shot = path.join(LOG_DIR, `export-${tag}-${Date.now()}.png`);
  await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
  return { dialogs: d, screenshot: shot };
}

/** 从 Gmail 最新验证码邮件摘要里取 6 位码（摘要形如 "... continue: 560312"） */
async function readLoginCode() {
  const mail = await ctx.newPage();
  try {
    for (let i = 0; i < 25; i++) {
      await gw.gotoSearch(mail, 'from:openai newer_than:10m');
      const rows = await gw.listRows(mail);
      for (const r of rows) {
        const m = String(r.snippet).match(/(\d{6})/);
        if (m && /code|验证码|verify|临时|temporary/i.test(r.subject)) return { code: m[1], subject: r.subject };
      }
      await mail.waitForTimeout(4000);
    }
    return null;
  } finally {
    await mail.close().catch(() => {});
  }
}

/** 点 Export（若还有弹窗再点 Confirm） */
async function clickExportConfirm() {
  const row = page
    .locator('div')
    .filter({ hasText: 'Export data' })
    .filter({ has: page.getByRole('button', { name: 'Export' }) })
    .last();
  const btn = (await row.count().catch(() => 0))
    ? row.getByRole('button', { name: 'Export' }).first()
    : page.getByRole('button', { name: /export chatgpt account data|^export$/i }).first();
  await btn.waitFor({ state: 'visible', timeout: 45000 });
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  await btn.click({ timeout: 15000 }).catch(() => {});
  await sleep(3000);
  result.step = 'export-clicked';
  const dialog = page.locator('[role="dialog"], [role="alertdialog"]').first();
  let clicked = null;
  if (await dialog.count().catch(() => 0)) {
    for (const re of [/^confirm/i, /^export$/i, /^continue$/i]) {
      const b = dialog.getByRole('button', { name: re }).first();
      if (await b.count().catch(() => 0)) {
        clicked = (await b.innerText().catch(() => '')).trim();
        await b.click({ timeout: 10000 }).catch(() => {});
        break;
      }
    }
  }
  return clicked;
}

/** 自动重新认证：等 Cloudflare → 选 Continue with email → 读 Gmail 验证码 → 提交 → 回设置页。 */
async function completeReauth() {
  const log = [];
  const note = (m) => log.push(`${new Date().toISOString().slice(11, 19)} ${m}`);
  const deadline = Date.now() + 180 * 1000;
  let authPage = null;
  let codeInput = null;
  let cfReloads = 0;
  let cfSince = 0;
  while (Date.now() < deadline) {
    for (const p of ctx.pages()) {
      if (apiHits.some((h) => isQueuedExport(h))) return false;
      const url = p.url();
      const body = await p.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
      if (/Performing security verification|Verifying you are human|Just a moment/i.test(body) || /\/cdn-cgi\/challenge/i.test(url)) {
        if (!cfSince) cfSince = Date.now();
        note(`CF check (${Math.round((Date.now() - cfSince) / 1000)}s) ${url.slice(0, 50)}`);
        if (Date.now() - cfSince > 20000 && cfReloads < 2) {
          cfReloads++;
          cfSince = Date.now();
          note('reload CF page');
          await p.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        continue;
      }
      cfSince = 0;
      if (/How do you want to log in/i.test(body)) {
        const emailBtn = p.getByRole('button', { name: /continue with email/i }).first();
        if ((await emailBtn.count().catch(() => 0)) && !(await emailBtn.isDisabled().catch(() => true))) {
          note('click Continue with email');
          await emailBtn.click({ timeout: 8000 }).catch((e) => note('email click err ' + String(e.message).slice(0, 60)));
          await sleep(2000);
        }
        continue;
      }
      let inp = p.locator('input[name="code"], input[autocomplete="one-time-code"], input[inputmode="numeric"]').first();
      if (!(await inp.count().catch(() => 0)) && /verify it's you|verification code|验证码/i.test(body)) {
        inp = p.getByLabel(/^code$/i).first();
        if (!(await inp.count().catch(() => 0))) inp = p.getByRole('textbox').first();
      }
      if ((await inp.count().catch(() => 0)) && (await inp.isVisible().catch(() => false))) {
        authPage = p;
        codeInput = inp;
        break;
      }
    }
    if (codeInput) break;
    await sleep(2000);
  }
  result.reauthLog = log.slice(-30);
  if (!codeInput) {
    result.reauthStage = 'no-code-input';
    result.reauthDebug = log.slice(-8).join(' | ');
    return false;
  }
  result.reauthStarted = true;
  result.reauthUrl = authPage.url();
  const got = await readLoginCode();
  if (!got) throw new Error('重新认证需要验证码，但没在 Gmail 找到验证码邮件');
  result.reauthCodeSource = got.subject;
  await codeInput.fill(got.code);
  await authPage.getByRole('button', { name: /^continue$/i }).first().click({ timeout: 10000 }).catch(() => {});
  for (let i = 0; i < 45; i++) {
    await sleep(2000);
    if (/chatgpt\.com/.test(authPage.url()) && !/auth\.openai\.com/.test(authPage.url())) break;
  }
  result.reauthDoneUrl = authPage.url();
  if (/auth\.openai\.com/.test(authPage.url())) {
    result.reauthStage = 'code-rejected-or-stuck';
    result.reauthDebug = (await authPage.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '')).replace(/\s+/g, ' ').slice(0, 220);
    return false;
  }
  if (authPage !== page) {
    await page.bringToFront().catch(() => {});
    await page.goto('https://chatgpt.com/settings/data-controls', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }
  await sleep(3000);
  return true;
}
async function waitAccepted(ms = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = apiHits.find((h) => isQueuedExport(h));
    if (hit) return hit;
    await sleep(1500);
  }
  return null;
}

try {
  await page.goto('https://chatgpt.com/settings/data-controls', { waitUntil: 'domcontentloaded', timeout: 60000 });
  result.cfPassed = await waitCf();
  if (!result.cfPassed) throw new Error('Cloudflare 挑战未通过');
  result.step = 'page-loaded';
  await sleep(3000);

  const s = await sessionState(page);
  result.session = { hasToken: s.hasToken, email: maskEmail(s.email) };
  if (!s.hasToken) throw new Error('登录态失效，需要先运行 relogin.mjs 或 open-login.mjs');

  const clicked = await clickExportConfirm();
  result.confirmButton = clicked;
  result.afterClick = await dumpDialogs('after-click');

  if (!confirm) {
    result.ok = true;
    result.note = '演练模式：未确认。确认导出请加 --yes';
  } else {
    result.confirmed = Boolean(clicked);
    result.step = 'confirm-clicked';

    // 第一次尝试：可能直接 200，也可能需要重新认证
    let accepted = await waitAccepted(20000);

    if (!accepted) {
      const didReauth = await completeReauth().catch((e) => {
        result.reauthError = String((e && e.message) || e);
        return false;
      });
      if (didReauth) {
        // 重新认证后回到设置页，再点一次 Export → Confirm（可能需要重试 2 次）
        if (!/settings\/data-controls/.test(page.url())) {
          await page.goto('https://chatgpt.com/settings/data-controls', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        }
        await sleep(4000);
        result.retryAttempts = [];
        // 优先处理「已打开的确认弹窗」：直接点 Confirm（不要再点 Export，会把弹窗换掉）
        for (let i = 0; i < 3 && !accepted; i++) {
          const dlg = page.locator('[role="dialog"], [role="alertdialog"]').first();
          let clickedInDialog = null;
          if (await dlg.count().catch(() => 0)) {
            const b = dlg.getByRole('button', { name: /confirm/i }).first();
            if (await b.count().catch(() => 0)) {
              clickedInDialog = (await b.innerText().catch(() => '')).trim();
              await b.click({ timeout: 8000 }).catch(() => {});
            }
          }
          if (!clickedInDialog) {
            result.retryConfirmButton = await clickExportConfirm();
          }
          accepted = await waitAccepted(45000);
          result.retryAttempts.push({ attempt: i + 1, accepted: Boolean(accepted), dialogButton: clickedInDialog, exportButton: result.retryConfirmButton });
          await sleep(2000);
        }
      }
    }

    result.serverAccepted = Boolean(accepted);
    result.exportApi = apiHits.slice(-10);
    result.ok = Boolean(accepted);
    result.note = accepted
      ? `导出已入队（HTTP ${accepted.status}，${accepted.body || ''}）`
      : '未拿到 2xx 导出响应，导出可能没提交成功';
    result.afterConfirm = await dumpDialogs('after-confirm').catch(() => null);
    result.afterConfirmText = await bodyText(300);
  }
} catch (e) {
  result.error = String((e && e.message) || e);
  result.exportApi = apiHits.slice(-10);
  try {
    result.failure = await dumpDialogs('failure');
  } catch {}
}

result.finishedAt = new Date().toISOString();
logLine('export.log', result);
fs.writeFileSync(path.join(LOG_DIR, 'last-export.json'), JSON.stringify(result, null, 2), 'utf8');
console.log(JSON.stringify(result, null, 2));
await ctx.close().catch(() => {});
process.exit(result.ok ? 0 : 1);
