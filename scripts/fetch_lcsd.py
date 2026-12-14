#!/usr/bin/env python3
"""
Fetch public swimming pool data from Hong Kong LCSD (康樂及文化事務署)
across all 18 districts and output structured JSON for the web app.
Uses Python 3 standard library only (no external pip dependencies).
"""

import html
import json
import os
import re
import ssl
import sys
import urllib.request
from datetime import datetime, timezone, timedelta
from html.parser import HTMLParser

HKT = timezone(timedelta(hours=8))

DISTRICTS = [
    # New Territories (新界)
    {"id": "loc15", "name": "北區", "region": "新界", "focus": True},
    {"id": "loc16", "name": "大埔", "region": "新界", "focus": True},
    {"id": "loc10", "name": "沙田", "region": "新界", "focus": True},
    {"id": "loc13", "name": "葵青", "region": "新界", "focus": False},
    {"id": "loc11", "name": "西貢", "region": "新界", "focus": False},
    {"id": "loc17", "name": "荃灣", "region": "新界", "focus": False},
    {"id": "loc12", "name": "屯門", "region": "新界", "focus": False},
    {"id": "loc14", "name": "元朗", "region": "新界", "focus": False},
    {"id": "loc18", "name": "離島", "region": "新界", "focus": False},
    # Kowloon (九龍)
    {"id": "loc6", "name": "深水埗", "region": "九龍", "focus": True},
    {"id": "loc5", "name": "油尖旺", "region": "九龍", "focus": True},
    {"id": "loc7", "name": "九龍城", "region": "九龍", "focus": False},
    {"id": "loc9", "name": "觀塘", "region": "九龍", "focus": False},
    {"id": "loc8", "name": "黃大仙", "region": "九龍", "focus": False},
    # Hong Kong Island (香港島)
    {"id": "loc3", "name": "中西區", "region": "香港島", "focus": False},
    {"id": "loc1", "name": "東區", "region": "香港島", "focus": False},
    {"id": "loc4", "name": "南區", "region": "香港島", "focus": False},
    {"id": "loc2", "name": "灣仔區", "region": "香港島", "focus": False},
]

MONTH_MAP = {
    "一月": 1, "二月": 2, "三月": 3, "四月": 4, "五月": 5, "六月": 6,
    "七月": 7, "八月": 8, "九月": 9, "十月": 10, "十一月": 11, "十二月": 12,
    "1月": 1, "2月": 2, "3月": 3, "4月": 4, "5月": 5, "6月": 6,
    "7月": 7, "8月": 8, "9月": 9, "10月": 10, "11月": 11, "12月": 12,
}

WEEKDAY_MAP = {
    "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 7,
}


def fetch_url(url, timeout=20):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; HKSwimStatusBot/1.0)",
            "Accept-Language": "zh-HK,zh;q=0.9,en;q=0.8",
        },
    )
    ctx = ssl.create_default_context()
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
        raw = resp.read()
    return raw.decode("utf-8", errors="replace")


def clean_html(fragment):
    if not fragment:
        return ""
    # Strip HTML comments
    text = re.sub(r"<!--.*?-->", "", fragment, flags=re.S)
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.I)
    text = re.sub(r"</p\s*>", "\n", text, flags=re.I)
    text = re.sub(r"</li\s*>", "\n", text, flags=re.I)
    text = re.sub(r"</div\s*>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text)
    text = text.replace("\xa0", " ").replace("\u3000", " ")
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.splitlines()]
    lines = [ln for ln in lines if ln]
    return "\n".join(lines)


def parse_chinese_time(period, hour_str, min_str):
    h = int(hour_str)
    m = int(min_str) if min_str else 0
    if period in ("下午", "晚上") and h < 12:
        h += 12
    elif period == "中午" and h < 12:
        h += 12
    elif period == "上午" and h == 12:
        h = 0
    return f"{h:02d}:{m:02d}"


def parse_sessions(text):
    """Parse LCSD session lines like 第一節：上午6時30分至中午12時"""
    sessions = []
    # Normalize spaces around digits and Chinese characters
    norm = re.sub(r"\s+", " ", text)
    pattern = re.compile(
        r"(第[一二三四]節)\s*[：:]\s*"
        r"(上午|中午|下午|晚上)?\s*(\d{1,2})\s*時(?:\s*(\d{1,2})\s*分)?\s*至\s*"
        r"(上午|中午|下午|晚上)?\s*(\d{1,2})\s*時(?:\s*(\d{1,2})\s*分)?"
    )
    for m in pattern.finditer(norm):
        label = m.group(1)
        p1, h1, m1 = m.group(2) or "上午", m.group(3), m.group(4)
        p2, h2, m2 = m.group(5) or p1, m.group(6), m.group(7)
        start = parse_chinese_time(p1, h1, m1)
        end = parse_chinese_time(p2, h2, m2)
        sessions.append({"label": label, "start": start, "end": end})
    return sessions


def parse_dmy_ranges(text):
    """Parse date ranges like 1.11.2026 - 31.3.2027 (tolerating spaces inside numbers)."""
    ranges = []
    # Remove spaces between digits and dots inside date patterns
    compact = re.sub(r"(\d)\s+(\d)", r"\1\2", text)
    compact = re.sub(r"(\d)\s*\.\s*(\d)", r"\1.\2", compact)
    pattern = re.compile(
        r"(\d{1,2})\.(\d{1,2})\.(\d{4})\s*[-–至]\s*(\d{1,2})\.(\d{1,2})\.(\d{4})"
    )
    for m in pattern.finditer(compact):
        d1, mo1, y1, d2, mo2, y2 = map(int, m.groups())
        try:
            s_iso = f"{y1:04d}-{mo1:02d}-{d1:02d}"
            e_iso = f"{y2:04d}-{mo2:02d}-{d2:02d}"
            datetime.strptime(s_iso, "%Y-%m-%d")
            datetime.strptime(e_iso, "%Y-%m-%d")
            ranges.append({"start": s_iso, "end": e_iso})
        except ValueError:
            pass
    return ranges


def split_top_level_trs(table_html):
    """Extract direct <tr>...</tr> elements from a table (ignoring nested tables)."""
    trs = []
    depth = 0
    tr_start = None
    for m in re.finditer(r"<(/?)(table|tr)\b[^>]*>", table_html, re.I):
        is_close = bool(m.group(1))
        tag = m.group(2).lower()
        if tag == "table":
            depth += -1 if is_close else 1
        elif tag == "tr" and depth == 1:
            if not is_close:
                tr_start = m.start()
            elif tr_start is not None:
                trs.append(table_html[tr_start:m.end()])
                tr_start = None
    return trs


def extract_cells(tr_html):
    """Extract (tag, colspan, inner_html) for direct <th>/<td> cells in a <tr>."""
    cells = []
    depth = 0
    cell_start = None
    cell_tag = None
    cell_colspan = 1
    content_start = None
    for m in re.finditer(r"<(/?)(table|td|th)\b([^>]*)>", tr_html, re.I):
        is_close = bool(m.group(1))
        tag = m.group(2).lower()
        attrs = m.group(3)
        if tag == "table":
            depth += -1 if is_close else 1
        elif tag in ("td", "th") and depth == 0:
            if not is_close:
                if "display:none" in attrs.replace(" ", "").lower():
                    cell_start = None
                    continue
                cell_start = m.start()
                content_start = m.end()
                cell_tag = tag
                cs = re.search(r"colspan\s*=\s*['\"]?(\d+)", attrs, re.I)
                cell_colspan = int(cs.group(1)) if cs else 1
            elif cell_start is not None and tag == cell_tag:
                cells.append((cell_tag, cell_colspan, tr_html[content_start:m.start()]))
                cell_start = None
    return cells


def parse_schedule_table(inner_table_html):
    """Parse the LCSD winter/summer schedule nested table."""
    trs = split_top_level_trs(inner_table_html)
    if len(trs) < 2:
        return []
    header_cells = extract_cells(trs[0])
    # Map each column index to month number
    col_months = []
    for _, colspan, content in header_cells:
        txt = clean_html(content).replace(" ", "")
        mo = MONTH_MAP.get(txt)
        for _ in range(colspan):
            col_months.append(mo)

    body_cells = extract_cells(trs[1])
    blocks = []
    col_idx = 0
    for _, colspan, content in body_cells:
        months_in_block = []
        for c in range(col_idx, min(col_idx + colspan, len(col_months))):
            mo = col_months[c]
            if mo is not None and mo not in months_in_block:
                months_in_block.append(mo)
        # Estimate half-month precision if colspan is smaller than 4 (e.g. April 1-15 vs 16-30)
        start_month = col_months[col_idx] if col_idx < len(col_months) else None
        end_col = min(col_idx + colspan - 1, len(col_months) - 1) if col_months else 0
        end_month = col_months[end_col] if col_months else None
        col_idx += colspan

        raw = clean_html(content)
        sessions = parse_sessions(raw)
        date_ranges = parse_dmy_ranges(raw)
        is_closed = len(sessions) == 0 and any(
            k in raw for k in ("維修", "暫停開放", "關閉", "休池")
        )

        # Extract concise open/maintenance note (excluding session and break lines)
        cleaned_for_note = re.sub(
            r"第[一二三四]節\s*[：:].*?(?:分|時)\s*至\s*(?:上午|中午|下午|晚上)?\s*\d{1,2}\s*時(?:\s*\d{1,2}\s*分)?",
            "",
            raw,
            flags=re.S,
        )
        cleaned_for_note = re.sub(
            r"[（(]\s*暫停開放時間[：:].*?[）)]",
            "",
            cleaned_for_note,
            flags=re.S,
        )
        note_lines = [ln.strip() for ln in cleaned_for_note.splitlines() if ln.strip()]
        note = " ".join(note_lines).strip()

        blocks.append({
            "months": months_in_block,
            "start_month": start_month,
            "end_month": end_month,
            "colspan": colspan,
            "is_closed": is_closed,
            "sessions": sessions,
            "date_ranges": date_ranges,
            "note": note,
            "raw_text": raw,
        })
    return blocks


def parse_cleansing(text):
    """Parse weekly cleansing day info."""
    day_num = None
    day_text = ""
    alt_day_num = None
    alt_day_text = ""
    m = re.search(r"逢星期([一二三四五六日])", text)
    if m:
        day_num = WEEKDAY_MAP.get(m.group(1))
        day_text = f"逢星期{m.group(1)}"
    m_alt = re.search(r"[（(]\s*星期([一二三四五六日])", text)
    if m_alt:
        alt_day_num = WEEKDAY_MAP.get(m_alt.group(1))
        alt_day_text = f"星期{m_alt.group(1)}"
    return {
        "day": day_num,
        "day_text": day_text or clean_html(text),
        "alt_day": alt_day_num,
        "alt_day_text": alt_day_text,
        "raw": text,
    }


def parse_notices_table(table_html):
    trs = split_top_level_trs(table_html)
    notices = []
    for tr in trs[1:]:  # skip header row
        cells = extract_cells(tr)
        if len(cells) == 1:
            txt = clean_html(cells[0][2])
            if "沒有相關的公告" in txt or not txt:
                continue
        if len(cells) >= 3:
            period = clean_html(cells[0][2])
            facility = clean_html(cells[1][2])
            reason = clean_html(cells[2][2])
            remark = clean_html(cells[3][2]) if len(cells) > 3 else ""
            if period or facility or reason:
                pm = re.search(
                    r"(\d{4})/(\d{1,2})/(\d{1,2})\s+(\d{1,2}:\d{2})\s*-\s*(\d{4})/(\d{1,2})/(\d{1,2})\s+(\d{1,2}:\d{2})",
                    period,
                )
                start_iso = f"{int(pm.group(1)):04d}-{int(pm.group(2)):02d}-{int(pm.group(3)):02d}T{pm.group(4)}" if pm else None
                end_iso = f"{int(pm.group(5)):04d}-{int(pm.group(6)):02d}-{int(pm.group(7)):02d}T{pm.group(8)}" if pm else None
                notices.append({
                    "period": period,
                    "start_iso": start_iso,
                    "end_iso": end_iso,
                    "facility": facility,
                    "reason": reason,
                    "remark": remark,
                })
    return notices


def parse_district_page(html_text, district_info, geo_lookup):
    pools = []
    # Split by <div class="panel panel-primary">
    panel_parts = re.split(r'<div\s+class="panel\s+panel-primary">', html_text, flags=re.I)
    for part in panel_parts[1:]:
        name_m = re.search(r"<h3[^>]*>(.*?)</h3>", part, re.S | re.I)
        if not name_m:
            continue
        name = clean_html(name_m.group(1))
        if not name or "游泳池" not in name:
            continue

        # Extract the main outer table inside panel-body
        body_m = re.search(r'<div\s+class="panel-body">(.*)', part, re.S | re.I)
        if not body_m:
            continue
        body_html = body_m.group(1)
        table_m = re.search(r"<table\b[^>]*>.*", body_html, re.S | re.I)
        if not table_m:
            continue

        # Trim to the closing </div> of panel-body
        trs = split_top_level_trs(table_m.group(0))

        pool = {
            "id": f"{district_info['id']}_{len(pools)+1}",
            "name": name,
            "name_en": "",
            "district_id": district_info["id"],
            "district_name": district_info["name"],
            "region": district_info["region"],
            "is_focus_district": district_info["focus"],
            "address": "",
            "phone": "",
            "facilities": [],
            "has_heated": False,
            "has_indoor": False,
            "has_main_pool": False,
            "heated_summary": [],
            "schedule_title": "",
            "schedule_blocks": [],
            "annual_maintenance": "",
            "cleansing": {},
            "notices": [],
            "photo_url": "",
            "source_url": f"https://www.lcsd.gov.hk/clpss/tc/webApp/Swimming.do?dist={district_info['id']}",
            "lat": None,
            "lng": None,
        }

        i = 0
        while i < len(trs):
            cells = extract_cells(trs[i])
            if len(cells) == 2:
                label = clean_html(cells[0][2])
                val_html = cells[1][2]
                val_txt = clean_html(val_html)
                if label == "地址":
                    pool["address"] = val_txt
                elif label == "電話號碼":
                    pool["phone"] = val_txt
                elif label == "設施":
                    fac_lines = [ln for ln in val_txt.splitlines() if ln]
                    pool["facilities"] = fac_lines
                    joined = "\n".join(fac_lines)
                    pool["has_heated"] = ("^" in joined) or ("暖水" in joined)
                    pool["has_indoor"] = "室內" in joined
                    pool["has_main_pool"] = "主池" in joined
                    heated_items = []
                    for ln in fac_lines:
                        if "^" in ln or "暖水" in ln:
                            # Short facility label before "("
                            short = re.sub(r"[*^]", "", ln).split("(")[0].split("（")[0].strip()
                            if short and short not in heated_items:
                                heated_items.append(short)
                    pool["heated_summary"] = heated_items
                elif label == "相片":
                    img_m = re.search(r'src="([^"]+)"', val_html, re.I)
                    if img_m:
                        src = img_m.group(1)
                        if src.startswith("/"):
                            src = "https://www.lcsd.gov.hk" + src
                        pool["photo_url"] = src
            elif len(cells) == 1:
                header_txt = clean_html(cells[0][2])
                if ("開放時間表" in header_txt) and i + 1 < len(trs):
                    pool["schedule_title"] = header_txt.splitlines()[0]
                    next_html = trs[i + 1]
                    nt = re.search(r"<table\b[^>]*>.*</table>", next_html, re.S | re.I)
                    if nt:
                        pool["schedule_blocks"] = parse_schedule_table(nt.group(0))
                    i += 1
                elif "配合每年維修工程" in header_txt and i + 1 < len(trs):
                    pool["annual_maintenance"] = clean_html(trs[i + 1])
                    i += 1
                elif "每周大清潔行動" in header_txt and i + 1 < len(trs):
                    pool["cleansing"] = parse_cleansing(clean_html(trs[i + 1]))
                    i += 1
                elif "暫停開放公告" in header_txt and i + 1 < len(trs):
                    next_html = trs[i + 1]
                    nt = re.search(r"<table\b[^>]*>.*</table>", next_html, re.S | re.I)
                    if nt:
                        pool["notices"] = parse_notices_table(nt.group(0))
                    i += 1
            i += 1

        # Enrich with data.gov.hk GeoJSON coordinates & English name
        geo = geo_lookup.get(name)
        if not geo:
            # Try fuzzy match ignoring spaces
            norm_name = name.replace(" ", "")
            for k, v in geo_lookup.items():
                if k.replace(" ", "") == norm_name or norm_name in k or k in norm_name:
                    geo = v
                    break
        if geo:
            pool["lat"] = geo.get("lat")
            pool["lng"] = geo.get("lng")
            pool["name_en"] = geo.get("name_en", "")
            if geo.get("swp_url"):
                pool["source_url"] = geo["swp_url"].replace("http://", "https://")

        pools.append(pool)
    return pools


def fetch_geo_lookup():
    url = "https://www.lcsd.gov.hk/datagovhk/facility/facility-swimming-pools.json"
    lookup = {}
    try:
        raw = fetch_url(url, timeout=20)
        data = json.loads(raw)
        for feat in data.get("features", []):
            props = feat.get("properties", {})
            name_tc = (props.get("NAME_TC") or "").strip()
            if not name_tc:
                continue
            lat = props.get("LATITUDE")
            lng = props.get("LONGITUDE")
            lookup[name_tc] = {
                "name_en": (props.get("NAME_EN") or "").strip(),
                "lat": float(lat) if lat else None,
                "lng": float(lng) if lng else None,
                "swp_url": (props.get("NSEARCH06_TC") or "").strip(),
            }
    except Exception as e:
        print(f"[WARN] Could not fetch data.gov.hk GeoJSON: {e}", file=sys.stderr)
    return lookup


def main():
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(repo_root, "data")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "pools.json")

    print("Fetching data.gov.hk swimming pool coordinates...")
    geo_lookup = fetch_geo_lookup()
    print(f"Loaded {len(geo_lookup)} coordinate records.")

    all_pools = []
    errors = []
    for d in DISTRICTS:
        url = f"https://www.lcsd.gov.hk/clpss/tc/webApp/Swimming.do?dist={d['id']}"
        try:
            page_html = fetch_url(url)
            district_pools = parse_district_page(page_html, d, geo_lookup)
            print(f"  [{d['region']}] {d['name']} ({d['id']}): {len(district_pools)} pools")
            all_pools.extend(district_pools)
        except Exception as e:
            msg = f"Failed to fetch {d['name']} ({d['id']}): {e}"
            print(f"  [ERROR] {msg}", file=sys.stderr)
            errors.append(msg)

    if not all_pools:
        print("No pools fetched; aborting without overwriting data/pools.json.", file=sys.stderr)
        sys.exit(1)

    now_hkt = datetime.now(HKT)
    payload = {
        "updated_at": now_hkt.isoformat(),
        "updated_at_display": now_hkt.strftime("%Y-%m-%d %H:%M HKT"),
        "source": "https://www.lcsd.gov.hk/tc/beach/swim-intro/swimlocation.html",
        "districts": DISTRICTS,
        "pool_count": len(all_pools),
        "errors": errors,
        "pools": all_pools,
    }

    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    print(f"\nSaved {len(all_pools)} pools across {len(DISTRICTS)} districts to {out_path}")


if __name__ == "__main__":
    main()
