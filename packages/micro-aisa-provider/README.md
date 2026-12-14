# Micro-AIsa Provider

在專案根目錄以 `node packages/micro-aisa-provider/src/providerServer.js` 啟動本機閘道，預設綁定 `127.0.0.1:4030`。請保留兩個相鄰工作區，服務會直接使用 AEO 稽核器，並在每次探索時重新計算兩份 SKILL.md 的 SHA-256。

```sh
curl http://127.0.0.1:4030/.well-known/api-catalog
curl http://127.0.0.1:4030/.well-known/agent-skills/index.json
curl -H 'Accept: text/markdown' http://127.0.0.1:4030/pricing.md
curl -H 'Content-Type: application/json' http://127.0.0.1:4030/v1/batch-quote \
  -d '{"items":[{"tool":"aeo-readiness-audit","quantity":3},{"tool":"downscale-8k-upscale","quantity":2},{"tool":"downscale-4k-video-upscale"}]}'
```

此批估價為 356 個本地計價單位，即 0.356 美元。估價不扣款。每筆最多 100 單位，每批最多 50 筆，請求上限 16 KiB。

- `GET /openapi.json` 描述請求、回應與擬議定價。服務說明在 `GET /llms.txt`。
- `POST /v1/tools/aeo-audit` 接受 `{"url":"example.org"}`，會讀取公開網站。只提交獲授權的公開網址，勿附憑證或私密參數。有可用回應且產出有效稽核時，`charged_usd` 模擬計入 0.002 美元。失敗與空結果均為零。
- `POST /v1/tools/upscale-quote` 接受單筆 `{"tool":"downscale-8k-upscale","quantity":1}`。8K 圖片每張 0.05 美元，4K 影片每 15 秒 0.25 美元。僅提供報價，不接收媒體。
- `provider-registry.json` 列出上架草案、轉介與跨平台規劃。AIsa 接入、分潤、SLA 和成本均未經平台確認。

**Dry-run only.** No settlement, wallet, Polar credit transfers, media processing or marketplace registration. The 1,000 credits per USD conversion, 20% margin floor and SLA targets are local planning assumptions. To enforce per-unit cost ceilings, pass trusted USD costs to `createProviderServer({ costs: { 'downscale-8k-upscale': 0.04 } })`. Unknown costs are marked `unverified`. Above-ceiling costs reject the entire quote with HTTP 409. Do not expose this unauthenticated local gateway publicly.
