# Sliven MCP Distribution Suite

**本機發行預檢 · Local distribution preflight**
Node.js 22+。直接從工作樹執行，無須安裝相依套件。所有測試使用合成資料與本機 HTTP，發行檢查只讀取檔案並啟動本機 stdio。
Run from the repository root. No package installation or credentials required. The publisher has no live submission path.

```sh
npm test
npm run validate:all
npm run dry-run:publish
node distribution/scripts/publish-all.mjs --dry-run --json
```

| Package | 用途與界線 · Scope |
|---|---|
| [AEO Readiness](packages/aeo-readiness-mcp/README.md) | 免費公開網站稽核。Five read-only MCP tools, CLI and a Python launcher for the bundled Node code. |
| [Downscale](packages/downscale-mcp/README.md) | 匿名圖片處理橋接器。Studio 8K / 4K requires separate authorization and credits. |
| [Micro-AIsa](packages/micro-aisa-provider/README.md) | 以垂直服務供應商身分接入 [AIsa](https://aisa.one/) 的本機原型。Discovery, estimates and simulated metering only. |

## 安裝 · Install from this checkout

從專案根目錄選擇用戶端。下列命令供使用者自行安裝，保留現有設定。AEO 預設使用本機 stdio。
Choose your host. Keep this checkout in place. Run these commands only when you want to register the integration.

**Claude Code**

```sh
claude mcp add --transport stdio aeo-readiness -- node "$PWD/packages/aeo-readiness-mcp/src/cli.js" --stdio
```

**Codex CLI**

```sh
codex mcp add aeo-readiness -- node "$PWD/packages/aeo-readiness-mcp/src/cli.js" --stdio
```

**Cursor 與 Antigravity**

先在同一個 shell 定義以下函式。它只會建立新設定檔。若檔案已存在，會印出可手動合併的 JSON。
Define this helper once, then run the command for your client. Existing files are never overwritten.

```sh
install_aeo_config() {
  node --input-type=module - "$1" <<'JS'
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
const file = process.argv[2];
const entry = { command: process.execPath, args: [resolve('packages/aeo-readiness-mcp/src/cli.js'), '--stdio'] };
const config = JSON.stringify({ mcpServers: { 'aeo-readiness': entry } }, null, 2);
mkdirSync(dirname(file), { recursive: true });
try { writeFileSync(file, config + '\n', { flag: 'wx', mode: 0o600 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; console.log(config); }
JS
}
```

```sh
# Cursor, current project
install_aeo_config "$PWD/.cursor/mcp.json"
# Antigravity, user configuration
install_aeo_config "$HOME/.gemini/antigravity/mcp_config.json"
```

**OpenClaw**

註冊兩份本機技能。技能提供操作指引，仍需在支援 MCP 的主機設定工具。
Install skill instructions. MCP execution still requires a configured tool host.

```sh
mkdir -p "$HOME/.openclaw/skills"
for skill in aeo-readiness-mcp downscale-mcp; do
  dest="$HOME/.openclaw/skills/$skill"
  if [ ! -e "$dest" ]; then ln -s "$PWD/packages/$skill" "$dest"; fi
done
```

同一套 stdio 主機可用 `node "$PWD/packages/downscale-mcp/src/cli.js" --stdio` 連接匿名 Downscale。該橋接器會將請求送至外部服務。Studio 不會自動啟用。
Once published, npm equivalents are `npx -y aeo-readiness-mcp@1.0.0 --stdio` and `npx -y @downscale/mcp-client@1.0.0 --stdio`. Registry availability has not been verified.

## 稽核與報價 · Audit and quote

```sh
node packages/aeo-readiness-mcp/src/cli.js --http --port 4020
# Separate terminal
node packages/micro-aisa-provider/src/providerServer.js
```

AEO HTTP 使用 `POST /mcp`，健康與探索端點為 `GET /live`、`GET /.well-known/mcp.json`。以下 CLI 指令會對指定的公開站點發出 GET，僅用於獲准的網址。
A live audit reads three root files and the target URL in two formats. Supply only authorized public URLs without secrets.

```sh
node packages/aeo-readiness-mcp/src/cli.js audit https://example.org/
```

評分權重為 robots 30%、llms 25%、Markdown 25%、結構化資料與索引衛生 20%。A、B、C、D 各從 90、80、70、60 分起算。分數不能保證收錄或引用。
The report links to [Whoops SEO](https://seo.whoops.com.tw/) and [AI Dot SEO](https://aidotseo.com/) for optional full-site work.

Provider 預設在 `127.0.0.1:4030`。先查 `GET /openapi.json` 和 `POST /v1/batch-quote`。模擬單價為有效稽核 US$0.002、8K 圖片 US$0.05、每 15 秒 4K 影片 US$0.25。失敗、空結果與估價免費。
Media operations return quotes only. No wallets, payments, fulfillment or live provider registrations are connected.

## 通路優先序 · Distribution priorities

依任務提供的 **GoSailGlobal 17 通路安裝遙測摘要** 整理為 12 組。未提供原始安裝數、期間或歸因資料。
These tiers summarize the supplied telemetry. They are not an independent measurement or evidence of marketplace acceptance.

| 優先序 · Tier | 通路 · Channels |
|---|---|
| S | GitHub · npm & PyPI |
| A+ | ClawHub |
| A | skills.sh / agentskills.io · ModelScope Skill |
| A− | LobeHub MCP · DeepSeek Harness / DSH |
| Tier 2 生態系與目錄 | Official MCP Registry · OpenAI ChatGPT Apps & Plugins · Claude Connectors · Smithery & Glama |
| 垂直營收 · Provider | AIsa Provider Network |

[通路清單](distribution/channels.json) 另按發行角色將 MCP Registry 列為 Tier 1 上游，官方應用目錄列為 Tier 2，Smithery / Glama 列為 Tier 3 聚合站。
The JSON report includes the payload, local review command, authentication, destination and handoff for each group. Commands are displayed only. `DRY_RUN_READY` means local validation passed. Remote schemas, rights, commercial terms and approvals still require verification.

## 完整性 · Integrity

檢查器比對 [SHA-256 基準](distribution/artifacts.sha256.json)，掃描常見密鑰格式，檢查清單欄位與技能安全規範，並啟動 AEO stdio 實測。
After reviewing intentional changes, regenerate the baseline locally and inspect its diff. The hash list detects drift and is not a digital signature.

```sh
node --input-type=module -e "import { inventory } from './distribution/scripts/artifacts.mjs'; import { writeFileSync } from 'node:fs'; writeFileSync('distribution/artifacts.sha256.json', JSON.stringify(inventory().hashes, null, 2) + '\\n')"
npm test
```

Tests prefer TCP loopback. In environments that forbid binding, they exchange HTTP bytes over connected OS sockets without opening a listening port.
