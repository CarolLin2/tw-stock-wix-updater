# 台畜敦南股票買賣記錄 — 每日自動核實與 Wix 網站維護專案

本專案於每個台股交易日 **台灣時間 14:45** 由 GitHub Actions 自動執行：
1. **核實交易日**：自動查詢臺灣證券交易所官方開休市日曆（並可於 `data/holidays-override.json` 手動追加颱風假）。非交易日或休市日完全不改網站。
2. **無頭瀏覽器核實行情**：透過 Playwright 啟動真實 Chromium 讀取：
   - 加權指數 `https://tw.stock.yahoo.com/t/idx.php`「日」線表格列（確認今日日期，抄錄「收」、「漲跌」、「金額(億)」）。
   - 順達收盤 `https://tw.stock.yahoo.com/quote/3211.TWO` 股票名稱下方左上方大字報價（確認顯示「收盤」與今日日期）。
   - 任一欄位缺漏或日期不符時，自動中止並回報受影響欄位，絕不以昨日數值代填。
3. **更新 `data.json` 與跨月自動結轉**：
   - 完整保留 `data.sheets` 過去所有月份快照（依日期由舊至新排序），頂層與今日快照同步。
   - 跨入新月份第一次成功更新時，自動將順達 `cumulativePrevious`（累計至上期）結轉為上月底最後一筆快照的 `totalValue`。
   - 透過 Wix 官方 MCP (`https://mcp.wix.com/mcp` -> `wix.headless.files.patch`) 僅更新網站 `54ca04a7-51bf-462b-98f7-cd35482cff4a` 的 `data.json`，不替換其他檔案。
4. **月底最後交易日自動產出 Excel**：
   - 當日確認為該月最後一個實際台股交易日時，立刻以 `templates/stock-ledger-template.xlsx` 為母版複製各日 `MMDD` 工作表（最新日期在最左側，保留全部公式、框線、字型、列高欄寬與備註），產出 `台畜敦南股票買賣記錄-<民國年>年<月份>月.xlsx` 並上傳至 GitHub Actions Artifacts 供下載。

---

## 5 分鐘上線設定教學

### 步驟 1：建立 GitHub 私有儲存庫並上傳檔案
1. 登入 [GitHub](https://github.com/)，點右上角 **`+` → `New repository`**。
2. Repository name 輸入 `tw-stock-wix-updater`，勾選 **Private（私有）**，點擊 **Create repository**。
3. 將本壓縮包解壓縮後的所有檔案與資料夾（注意要包含隱藏資料夾 `.github`！）上傳至該儲存庫。

### 步驟 2：取得 Wix API Key 與 Account ID
1. 登入你的 Wix 後台，前往 **[Wix API Keys 管理頁](https://manage.wix.com/account/api-keys)**。
2. 點擊 **Generate API Key**：
   - 名稱可填 `GitHub Stock Updater`。
   - 權限（Permissions）請勾選 **Wix Headless / Site Management（網站與檔案管理相關權限）**。
3. 產生後複製這串 **API Key**（只會顯示一次），同時複製同頁面右上角顯示的 **Account ID**。

### 步驟 3：在 GitHub 填入 Secrets（安全金鑰）
1. 回到你的 GitHub 儲存庫頁面，點擊上方 **`Settings`** → 左側選單 **`Secrets and variables` → `Actions`**。
2. 點擊 **`New repository secret`** 新增以下兩筆金鑰：
   - 第 1 筆：Name 填 `WIX_API_KEY`，Secret 貼上剛才複製的 Wix API Key。
   - 第 2 筆：Name 填 `WIX_ACCOUNT_ID`，Secret 貼上剛才複製的 Wix Account ID。

### 步驟 4：立即手動測試一次
1. 點擊 GitHub 儲存庫上方的 **`Actions`** 頁籤。
2. 點選左側「**台股每日收盤核實與 Wix 網站自動維護**」，再點右側 **`Run workflow`** 按鈕（若想順便測試產出 Excel，可把選項改成 `true`）。
3. 執行完成後點進該次紀錄，最下方 **Artifacts** 區塊即可直接下載產出的 `.xlsx` 報表！

---

## 日後如果有「買進 / 賣出 / 配股」異動怎麼辦？
平時完全不需動手；若某天有買賣股票或除權息股數異動，只需在 GitHub 打開 `data/data.json`，修改頂層 `holdings` 裡的股數或成本後儲存（Commit），當天 14:45 排程就會自動以新股數與新成本繼續往下算！
