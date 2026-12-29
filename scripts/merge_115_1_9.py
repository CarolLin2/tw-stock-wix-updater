import glob, json, re, openpyxl

def parse_name_ticker(val):
    if not val:
        return "", ""
    s = str(val).strip()
    m = re.match(r'^(.+?)\(([^)]+)\)$', s)
    return (m.group(1).strip(), m.group(2).strip()) if m else (s, "")

def num_or_none(v):
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)):
        return v
    try:
        return float(str(v).replace(",", "").strip())
    except Exception:
        return None

files = sorted(glob.glob("台畜敦南股票明細表-1150[1-9].xlsx"))
imported = []

for f in files:
    wb_val = openpyxl.load_workbook(f, data_only=True)
    wb_f = openpyxl.load_workbook(f, data_only=False)
    roc_y = int(re.search(r'(\d{5})\.xlsx$', f).group(1)[:3])
    for sname in wb_val.sheetnames:
        ws, ws_f = wb_val[sname], wb_f[sname]
        date_str = f"{roc_y + 1911}-{sname[:2]}-{sname[2:]}"
        m_d = re.search(r'(\d+)年\s*(\d+)月(\d+)日', str(ws.cell(2, 1).value or ""))
        if m_d:
            date_str = f"{int(m_d.group(1))+1911}-{int(m_d.group(2)):02d}-{int(m_d.group(3)):02d}"

        holdings, tot_row = [], None
        for r in range(7, ws.max_row + 1):
            a_val = ws.cell(r, 1).value
            if a_val is None:
                continue
            if str(a_val).strip() == "合計":
                tot_row = r
                break
            name, ticker = parse_name_ticker(a_val)
            sell_s = num_or_none(ws.cell(r, 6).value)
            sale_per = num_or_none(ws.cell(r, 8).value)
            cost_f = ws_f.cell(r, 12).value
            item = {
                "name": name,
                "ticker": ticker,
                "averageCost": num_or_none(ws.cell(r, 2).value),
                "openingShares": num_or_none(ws.cell(r, 3).value) or 0,
                "stockDividendShares": num_or_none(ws.cell(r, 4).value) or 0,
                "purchasedShares": num_or_none(ws.cell(r, 5).value) or 0,
                "soldShares": sell_s or 0,
                "endingShares": num_or_none(ws.cell(r, 7).value) or 0,
                "salePrice": (sale_per * sell_s) if (sale_per is not None and sell_s is not None) else None,
                "feesTax": num_or_none(ws.cell(r, 9).value) or 0,
                "realizedProfit": num_or_none(ws.cell(r, 10).value) or 0,
                "costTotal": num_or_none(ws.cell(r, 12).value) or 0,
                "close": num_or_none(ws.cell(r, 13).value),
                "estimatedProfit": num_or_none(ws.cell(r, 14).value) or 0,
            }
            if isinstance(cost_f, str) and cost_f.startswith("="):
                item["costFormula"] = cost_f.lstrip("=")
            holdings.append(item)

        ledger_summary = None
        if tot_row:
            ledger_summary = {
                "realized": {
                    "monthValue": num_or_none(ws.cell(7, 17).value) or 0,
                    "cumulativePrevious": num_or_none(ws.cell(7, 18).value) or 0,
                    "totalValue": num_or_none(ws.cell(7, 19).value) or 0,
                },
                "unrealized": {
                    "monthValue": num_or_none(ws.cell(tot_row, 17).value) or 0,
                    "cumulativePrevious": num_or_none(ws.cell(tot_row, 18).value) or 0,
                    "totalValue": num_or_none(ws.cell(tot_row, 19).value) or 0,
                },
            }

        imported.append({
            "date": date_str,
            "indexClose": num_or_none(ws.cell(2, 5).value),
            "indexChange": num_or_none(ws.cell(2, 6).value),
            "turnoverYi": num_or_none(ws.cell(2, 12).value),
            "updatedAt": "歷史匯入",
            "holdings": holdings,
            "ledgerSummary": ledger_summary,
        })

with open("data/data.json", "r", encoding="utf-8") as fp:
    data = json.load(fp)

by_date = {s["date"]: s for s in imported if s.get("date")}
for s in data.get("sheets", []):
    if s.get("date"):
        by_date[s["date"]] = s

data["sheets"] = [by_date[d] for d in sorted(by_date)]
with open("data/data.json", "w", encoding="utf-8") as fp:
    json.dump(data, fp, ensure_ascii=False, indent=2)
print(f"Merged {len(imported)} sheets, total={len(data['sheets'])}")
