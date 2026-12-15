# dsh-chat-to-memory

[English](README.en.md)

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

把 **ChatGPT / DeepSeek 网页端的官方导出**接进 DeepSeek Harness 的本地长期记忆：自动导出、下载、解析、按原话去重、蒸馏，再合并进记忆文件。全程在插件内完成，不直接改写记忆。

当前版本：**v1.4.2**

## 能做什么

| 能力 | 说明 |
|---|---|
| 自动导出 | ChatGPT 触发官方导出并查邮件取下载链接；DeepSeek 走官方导出接口 |
| 增量去重 | 每句用户原话做哈希，只蒸馏没见过的；老会话里的新问答也会导入 |
| 可回溯 | 分来源账本（chatgpt / deepseek / dsh）+ `trace_origin`，能回到原话和时间 |
| 引述校验 | 蒸馏出的引述必须能在原文里找到，找不到就降置信并标记 |
| 省流量 | 导出未变化就跳过下载 |

## 安装

```powershell
cd $env:DSH_HOME\profiles\desktop
pnpm add github:wojiao42/dsh-chat-to-memory
```

在 profile 的 `package.json` 里把 `dsh-chat-to-memory` 加进 `dsh.profile.bundles`，然后重载插件。

## 工具

| 工具 | 用途 |
|---|---|
| `import_run` | ChatGPT 全链路：触发 → 等邮件 → 下载 → 扫描 → 蒸馏 → 合并 |
| `import_deepseek` | DeepSeek 全链路 |
| `import_scan` / `import_distill` / `import_preview` | 分步执行与预览 |
| `trace_origin` | 按关键词或会话 ID 回查原话 |

## 存储与安全

- 账本：`profile\imports\<来源>\ledger.jsonl`；每次运行摘要：`runs\<runId>.json`
- 导出包与解压目录按日期保留；**确认新导出包含旧导出全部会话后**才清理旧包
- 只读官方导出，不模拟登录、不高频抓取；令牌与登录态不进仓库

## 文档

- [English（精简）](README.en.md)
- 细节与排错：`profile\NOTES-PROJECTS.md`（你自己的工作区）

MIT License
