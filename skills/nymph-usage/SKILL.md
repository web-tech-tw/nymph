---
name: nymph-usage
version: 1.0.0
description: Nymph 官方使用說明與串接指南（Discord、LINE、遠端 MCP OAuth 2.1 自動授權、手動權杖申請與可用工具清單）。當使用者詢問如何使用、安裝、邀請或串接 Nymph 時讀取此技能。
always: false
---

# Nymph (寧芙) 使用說明

Nymph 是由臺灣網際網路技術推廣組織（Web Tech TW）維護的開源 AI 技術顧問服務，提供架構諮詢、除錯診斷與社群工程知識庫檢索。

- 官方網站：https://web-tech.tw
- GitHub 專案：https://github.com/web-tech-tw/nymph

## 1. 在 Discord 中使用
- 邀請機器人：https://discord.com/oauth2/authorize?client_id=921702227016560690
- 伺服器頻道：在頻道中 `@Nymph` 並輸入問題。
- 私訊諮詢：直接傳送私訊（DM）給 Nymph。

## 2. 在 LINE 中使用
- 加入官方帳號好友：https://line.me/R/ti/p/@336jwweq
- 可一對一私訊，或將 Nymph 邀請進 LINE 群組提問。

## 3. 在個人開發工具中使用（遠端 MCP）
支援 Antigravity、Claude Code / Desktop、Codex、Cursor 等 MCP 客戶端：

- **推薦方式（OAuth 2.1 自動授權）**：
  只需在 MCP 設定檔加入遠端網址 `https://web-tech.tw/nymph/mcp`（不需手動填寫 Token）。首次連線時瀏覽器會自動開啟 Sara 登入與授權頁，同意後系統會自動為客戶端簽發 MCP 權杖。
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
- **權杖管理與手動申請（適用於尚未支援 OAuth 的客戶端）**：
  前往 https://web-tech.tw/nymph/mcp/tokens 使用 Sara 登入，即可檢視、輪替、撤銷或手動簽發 MCP 權杖，並在設定檔加上 `Authorization: Bearer <YOUR_MCP_TOKEN>` 標頭。

## 4. MCP 可用工具
- `consult_nymph_wisdom`：向寧芙發起深入技術諮詢、架構分析與除錯診斷。
- `absorb_nymph_wisdom`：檢索社群工程知識庫與架構決策紀錄。
- `fetch_hacker_news`：取得 Hacker News 熱門／最新文章、關鍵字搜尋或單篇討論。
- `my_nymph_impression`：查詢目前 MCP 權杖持有者的個人檔案。

## 5. 關於自架（Self-hosting）
一般使用者建議直接使用官方託管服務（Discord、LINE 或遠端 MCP），不推薦自行架設；有進階客製部署需求者可參考 GitHub README 中的折疊自架說明。
