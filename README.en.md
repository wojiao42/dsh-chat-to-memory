# dsh-chat-to-memory

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

[简体中文](README.md)

Imports **official ChatGPT and DeepSeek exports** into DeepSeek Harness local memory: trigger the export, fetch the download link, parse, dedupe by per-turn hash, distil with the host model, and merge into memory files. Everything runs inside the plugin; memory files are written by the memory plugin, not here.

Version: **v1.4.2**

## Features

| Feature | Detail |
|---|---|
| Automatic export | ChatGPT is triggered through the official export page and the link is read from Gmail; DeepSeek uses its official export API |
| Incremental dedupe | Hashes every user turn and only distils unseen text, including new turns inside old conversations |
| Traceable | Per-source ledgers (chatgpt / deepseek / dsh) plus `trace_origin` to recover the original words and timestamp |
| Quote check | Every distilled quote must exist in the original text; otherwise it is flagged and the confidence is lowered |
| Cheap reruns | Skips downloading when the export has not changed |

## Install

```powershell
cd $env:DSH_HOME\profiles\desktop
pnpm add github:wojiao42/dsh-chat-to-memory
```

Add `dsh-chat-to-memory` to `dsh.profile.bundles` in the profile `package.json`, then reload the plugin.

## Tools

| Tool | Purpose |
|---|---|
| `import_run` | ChatGPT pipeline: trigger → wait for mail → download → scan → distil → merge |
| `import_deepseek` | DeepSeek pipeline |
| `import_scan` / `import_distill` / `import_preview` | Step-by-step runs and dry preview |
| `trace_origin` | Look up original turns by keyword or conversation ID |

## Storage and safety

- Ledgers: `profile\imports\<source>\ledger.jsonl`; per-run reports: `runs\<runId>.json`
- Exports and extracted folders are kept by date; older ones are removed **only after the newer export is verified to contain all older conversations**
- Reads official exports only; no login simulation, no aggressive scraping; credentials stay out of the repository

MIT License
