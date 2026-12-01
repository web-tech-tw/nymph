# Nymph (寧芙)

正體中文 | [English](README.md)

> **您的專屬 AI 技術顧問**  
> 來自 Web-Tech-TW  
> 匠心打造 以開源 AI 技術驅動的多平台智慧技術顧問服務

Nymph 是一個由社群驅動的資深技術顧問智慧體服務，由臺灣網際網路技術推廣組織（Web Tech TW）營運與維護，專為開發者提供專業、深入且具脈絡的系統架構諮詢、除錯指引與工程經驗檢索。

![Nymph Avatar](avatar.png)

---

## 服務核心能力

* **資深技術架構諮詢**：提供前端、後端、雲端架構、網路通訊與資安素養等領域的專業技術建議與除錯診斷。
* **社群工程知識庫檢索**：即時檢索社群歷年沉澱的技術討論、架構決策紀錄與真實除錯筆記。
* **長脈絡多輪對話**：具備上下文理解與對話記憶能力，在多輪討論中持續追蹤問題脈絡。
* **跨平台與多元管道支援**：支援透過 Discord、LINE，或透過 Model Context Protocol (MCP) 直接接入個人開發環境。

---

## 如何使用 Nymph 服務

### 1. 在 Discord 中使用

* **邀請機器人**：點擊 [邀請 Nymph 至 Discord 伺服器](https://discord.com/oauth2/authorize?client_id=921702227016560690)。
* **伺服器頻道**：在已加入 Nymph 的伺服器頻道中 `@Nymph` 並輸入你的問題。
* **私訊諮詢**：直接向 Nymph 發送私訊 (DM) 進行一對一技術諮詢。

### 2. 在 LINE 中使用

* **一對一諮詢**：點擊 [加入 Nymph 官方帳號](https://line.me/R/ti/p/@336jwweq) 為好友，直接發送訊息進行諮詢。
* **群組諮詢**：將 Nymph 邀請加入 LINE 群組，即可在群組中發送訊息進行提問。

### 3. 在個人開發工具中使用（透過 MCP 遠端串接）

你可以透過 Model Context Protocol (MCP) 標準，將 Nymph 作為遠端技術顧問直接整合進你的編輯器或 AI 客戶端（如 Antigravity、Claude Code/Desktop、Codex、Cursor 等）。

將 Nymph MCP 伺服器網址加入你的 MCP 設定檔（如 `mcp_config.json` 或 `mcp.json`）：

```json
{
  "mcpServers": {
    "nymph": {
      "type": "http",
      "url": "https://web-tech.tw/nymph/mcp"
    }
  }
}
```

首次連線時，Nymph 會自動觸發 OAuth 2.1 認證：瀏覽器將開啟 Sara 登入與授權頁面，同意後系統會自動為你的客戶端簽發 MCP 權杖。你隨時可以前往 [https://web-tech.tw/nymph/mcp/tokens](https://web-tech.tw/nymph/mcp/tokens) 檢視、輪替或撤銷已簽發的權杖。

<details>
<summary>手動申請與設定權杖（適用於尚未支援 OAuth 的客戶端）</summary>

1. 前往權杖管理頁面（[https://web-tech.tw/nymph/mcp/tokens](https://web-tech.tw/nymph/mcp/tokens)），點擊「使用 Sara 登入」。
2. 輸入權杖標籤（例如：`Cursor IDE` 或 `My MacBook`），點擊「簽發新權杖」並複製產生的金鑰。
3. 在 MCP 設定檔中加上 `Authorization` 標頭：

```json
{
  "mcpServers": {
    "nymph": {
      "type": "http",
      "url": "https://web-tech.tw/nymph/mcp",
      "headers": {
        "Authorization": "Bearer <你的_MCP_TOKEN>"
      }
    }
  }
}
```

</details>

完成連線後，你的 AI 助手即可在對話中直接調用以下 Nymph 專屬能力：

* `consult_nymph_wisdom`：向寧芙發起深入的技術諮詢、架構分析與除錯診斷。
* `absorb_nymph_wisdom`：檢索並汲取社群歷年沉澱的工程知識庫、架構決策與解決方案。
* `fetch_hacker_news`：取得 Hacker News 新聞——熱門／最新列表、關鍵字搜尋，或單則故事與其討論。
* `my_nymph_impression`：取得這份 MCP 連線權杖持有者的個人檔案。

---

## 常見諮詢範例

* **架構與技術選型**
  > 「我們正在規劃大型前後端分離專案，請分析微前端架構與 Monorepo 方案在維護成本與效能上的取捨。」

* **疑難排查與錯誤診斷**
  > 「在 Docker 容器內編譯原生 Node.js 模組時出現 node-gyp 報錯，常見的原因與排查步驟是什麼？」

* **社群知識庫查詢**
  > 「請幫我搜尋社群知識庫，看看過往關於 OAuth2 與 JWT 權杖更新機制的最佳實踐與決策紀錄。」

* **網路通訊與資安概念**
  > 「請說明 HTTP/2 多工傳輸與 HTTP/3 基於 QUIC 的連線機制在封包遺失場景下的差異。」

---

## 自架 Nymph（Self-hosting）

> 一般使用建議直接接入官方託管的 Nymph 服務（Discord、LINE 或遠端 MCP），並不推薦自行架設。Nymph 以 [MIT License](LICENSE) 開源，以下步驟僅供進階客製部署參考。

<details>
<summary>展開自架部署步驟（不建議一般使用者自行架設）</summary>

### 1. 環境需求

* [Bun](https://bun.sh/) (>= 1.2)
* MongoDB
* OpenAI 相容 API 金鑰
* 依需求：Discord Bot Token、LINE 官方帳號金鑰

### 2. 安裝與設定

```sh
bun install
cp .env.sample .env     # 填入金鑰與連線設定
cp mcp.sample.toml mcp.toml
```

主要環境變數：

| 變數名稱 | 說明 |
| :--- | :--- |
| `BASE_URL` / `HTTP_PORT` | HTTP 服務網址與埠號（預設：`3000`） |
| `MONGODB_URI` | MongoDB 連線字串 |
| `OPENAI_API_KEY` | OpenAI 相容 API 金鑰 |
| `OPENAI_BASE_URL` | OpenAI 相容 API 基礎網址 |
| `OPENAI_MODEL` | 模型名稱 |
| `OPENAI_REASONING_EFFORT` | 選填的思考強度(如 `low` / `medium` / `high`;可用值依供應商與模型而定) |
| `DISCORD_BOT_TOKEN` | Discord Bot Token |
| `LINE_CHANNEL_ACCESS_TOKEN` / `LINE_CHANNEL_SECRET` | LINE 官方帳號金鑰 |
| `SARA_INTE_HOST` / `SARA_RECV_HOST` | Sara 統一身分系統端點 |

### 3. 沒有 LLM API 金鑰嗎？

沒有預算申請 LLM API？沒問題！

[NVIDIA Build](https://build.nvidia.com/explore/discover) 提供了 100 多個模型，
全部掛在免費的 OpenAI 相容 API 後面。
只要用 Email 註冊，完全不用信用卡，
開啟任意模型頁面，點擊 **Get API Key** 即可取得免費的 `nvapi-` 金鑰。

在 NVIDIA NIM 上推薦使用 **`openai/gpt-oss-20b`**，
開放權重、多語言推理能力強且延遲低 —
同時也是 `.env.sample` 的預設值：

```sh
OPENAI_API_KEY="nvapi-..."
OPENAI_BASE_URL="https://integrate.api.nvidia.com/v1"
OPENAI_MODEL="openai/gpt-oss-20b"
```

### 4. 啟動服務

```sh
# 開發模式（熱重載）
bun run dev

# 正式運行
bun run start
```

也可以用 Docker 運行：

```sh
docker build -t nymph .
docker run --env-file .env -p 3000:3000 nymph
```

</details>

---

## 關於我們

Nymph 由臺灣網際網路技術推廣組織 (Taiwan Web Technology Promotion Organization) 維護與推廣，旨在協助社群成員互相交流技術、傳承工程經驗與共同成長。

* 官方網站：[臺灣網際網路技術推廣組織](https://web-tech.tw)
* 機器人安裝：[Discord 機器人](https://discord.com/oauth2/authorize?client_id=921702227016560690)｜[LINE 官方帳號](https://line.me/R/ti/p/@336jwweq)

---

## 授權

本專案採用 [MIT License](LICENSE) 授權。
