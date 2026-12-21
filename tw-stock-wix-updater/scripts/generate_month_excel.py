import os
import sys
import json
import hashlib
import datetime
import openpyxl

DATA_PATH = os.environ.get("DATA_JSON_PATH", "data/data.json")
STATUS_PATH = os.environ.get("STATUS_OUT_PATH", "outputs/run-status.json")
TEMPLATE_PATH = os.environ.get("EXCEL_TEMPLATE_PATH", "templates/stock-ledger-template.xlsx")
OUTPUTS_DIR = os.environ.get("OUTPUTS_DIR", "outputs")
FORCE_EXCEL = os.environ.get("FORCE_MONTH_END_EXCEL", "false").lower() == "true"

WEEKDAYS_ZH = ["一", "二", "三", "四", "五", "六", "日"]


def format_roc_date_header(date_str: str) -> str:
    y, m, d = map(int, date_str.split("-"))
    roc_y = y - 1911
    wd = WEEKDAYS_ZH[datetime.date(y, m, d).weekday()]
    return f"日期: {roc_y}年 {m:02d}月{d:02d}日 ( {wd} )"


def compute_snapshots_hash(snapshots: list) -> str:
    raw = json.dumps(snapshots, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def populate_worksheet(ws, snap: dict):
    date_str = snap["date"]
    y, m, d = map(int, date_str.split("-"))
    roc_y = y - 1911

    # 1. 更新標題列與市場行情列 (Row 1 & Row 2)
    ws["A1"].value = f"台畜敦南公司 - 股票買賣記錄 - {roc_y}年 {m}月"
    ws["A2"].value = format_roc_date_header(date_str)
    ws["E2"].value = float(snap["indexClose"]) if snap.get("indexClose") is not None else None
    ws["F2"].value = float(snap["indexChange"]) if snap.get("indexChange") is not None else None
    ws["L2"].value = float(snap["turnoverYi"]) if snap.get("turnoverYi") is not None else None

    # 2. 更新持股列 (Row 7 順達 3211)，保留 B7, G7, N7, S7, J8, L8, N8, Q8, S8 所有公式！
    holdings = snap.get("holdings") or []
    shun_da = next((h for h in holdings if str(h.get("ticker")) == "3211"), None)

    if shun_da:
        ticker = shun_da.get("ticker", "3211")
        name = shun_da.get("name", "順達")
        ws["A7"].value = f"{name}({ticker})"
        ws["C7"].value = shun_da.get("openingShares")
        ws["D7"].value = shun_da.get("stockDividendShares")
        ws["E7"].value = shun_da.get("purchasedShares")
        ws["F7"].value = shun_da.get("soldShares")
        # G7 為公式 '=C7+D7+E7-F7'，保留不覆蓋
        ws["H7"].value = shun_da.get("salePrice")
        ws["I7"].value = shun_da.get("feesTax")
        ws["J7"].value = shun_da.get("realizedProfit")
        ws["L7"].value = shun_da.get("costTotal")
        ws["M7"].value = float(shun_da["close"]) if shun_da.get("close") is not None else None
        # N7 為公式 '=ROUND((M7-B7)*G7,0)'，保留不覆蓋
        # R8 為未實現「累計至上期」
        if shun_da.get("cumulativePrevious") is not None:
            ws["R8"].value = shun_da.get("cumulativePrevious")

    # 若當日有已實現損益持股列紀錄，亦同步寫入 Q7 (本月已實現)；無則維持 0
    realized_holdings = [h for h in holdings if h.get("investmentStatus") == "已實現"]
    if realized_holdings:
        ws["Q7"].value = sum(NumberOrZero(h.get("monthValue")) for h in realized_holdings)
    else:
        ws["Q7"].value = 0


def NumberOrZero(v):
    return float(v) if v is not None else 0


def main():
    if not os.path.exists(STATUS_PATH):
        print("[SKIP_EXCEL] 無 run-status.json，略過。")
        return

    with open(STATUS_PATH, "r", encoding="utf-8") as f:
        status = json.load(f)

    if not status.get("ok") or status.get("skipped"):
        print(f"[SKIP_EXCEL] 今日非交易日或核實未通過 ({status.get('date')})。")
        return

    today_str = status["date"]
    is_month_last = status.get("isMonthLastTradingDay", False)

    if not is_month_last and not FORCE_EXCEL:
        print(f"[OK_DAILY] {today_str} 非當月最後交易日，保持安靜不產出月底 Excel。")
        return

    with open(DATA_PATH, "r", encoding="utf-8") as f:
        data_json = json.load(f)

    year_month = today_str[:7]  # YYYY-MM
    y, m, _ = map(int, today_str.split("-"))
    roc_y = y - 1911

    month_snapshots = [
        s for s in (data_json.get("sheets") or [])
        if isinstance(s, dict) and str(s.get("date", "")).startswith(year_month)
    ]
    month_snapshots.sort(key=lambda s: s["date"])

    if not month_snapshots:
        print(f"[FAIL] date={today_str} fields=data.sheets reason=找不到 {year_month} 月份快照", file=sys.stderr)
        sys.exit(1)

    # 核對官方交易日曆是否有缺漏日期
    expected_days = status.get("monthTradingDays") or []
    present_days = {s["date"] for s in month_snapshots}
    missing_days = [d for d in expected_days if d <= today_str and d not in present_days]

    os.makedirs(OUTPUTS_DIR, exist_ok=True)
    out_filename = f"台畜敦南股票買賣記錄-{roc_y}年{m}月.xlsx"
    out_path = os.path.join(OUTPUTS_DIR, out_filename)
    meta_path = os.path.join(OUTPUTS_DIR, f"{out_filename}.meta.json")

    snap_hash = compute_snapshots_hash(month_snapshots)
    if os.path.exists(out_path) and os.path.exists(meta_path):
        try:
            with open(meta_path, "r", encoding="utf-8") as mf:
                old_meta = json.load(mf)
            if old_meta.get("hash") == snap_hash:
                print(f"[EXCEL_UNCHANGED] {out_filename} 與既有快照完全一致，保留原檔不重製。")
                return
        except Exception:
            pass

    # 載入母版 Excel
    wb = openpyxl.load_workbook(TEMPLATE_PATH, data_only=False)
    original_sheet_names = list(wb.sheetnames)
    base_master_ws = wb[original_sheet_names[0]]

    # 針對每個可用交易日建立工作表 (命名 MMDD)
    target_mmdds = []
    for snap in sorted(month_snapshots, key=lambda s: s["date"], reverse=True):
        _, sm, sd = map(int, snap["date"].split("-"))
        mmdd = f"{sm:02d}{sd:02d}"
        target_mmdds.append(mmdd)

        # 若母版中已有同名 MMDD 工作表則以其為基底複製，否則複製母版第一張工作表
        src_ws = wb[mmdd] if mmdd in wb.sheetnames else base_master_ws
        cloned_ws = wb.copy_worksheet(src_ws)
        cloned_ws.title = f"__NEW_{mmdd}"
        populate_worksheet(cloned_ws, snap)

    # 移除母版舊工作表，將新工作表正式命名為 MMDD
    for old_name in original_sheet_names:
        del wb[old_name]

    ordered_sheets = []
    for mmdd in target_mmdds:
        ws = wb[f"__NEW_{mmdd}"]
        ws.title = mmdd
        ordered_sheets.append(ws)

    # 確保工作表由新到舊（最新日期放最左側）並將第一張設為開啟時預選頁籤
    wb._sheets = ordered_sheets
    for idx, ws in enumerate(wb._sheets):
        ws.views.sheetView[0].tabSelected = (idx == 0)
    wb.active = 0

    wb.save(out_path)

    meta_info = {
        "yearMonth": year_month,
        "fileName": out_filename,
        "hash": snap_hash,
        "isComplete": len(missing_days) == 0,
        "missingDays": missing_days,
        "sheetCount": len(ordered_sheets),
        "sheetsOrder": target_mmdds,
    }
    with open(meta_path, "w", encoding="utf-8") as mf:
        json.dump(meta_info, mf, ensure_ascii=False, indent=2)

    if missing_days:
        print(
            f"[WARN_INCOMPLETE_EXCEL] 已產出 {out_filename}（非完整檔），缺漏交易日：{', '.join(missing_days)}"
        )
    else:
        print(f"[OK_EXCEL] 已成功產出完整當月檔案：{out_filename}（共 {len(ordered_sheets)} 個交易日分頁）")


if __name__ == "__main__":
    main()
