/* =========================================================
   香港公眾泳池即時狀況 — 前端核心邏輯
   ========================================================= */

const STORAGE_KEYS = {
  favorites: "hk_swim_favorites_v1",
  theme: "hk_swim_theme_v1",
};

const WEEKDAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];

// 常用 5 區季節排序規則：
// 冬季 (11月–3月)：北區最優先，其次大埔、沙田、深水埗、油尖旺
// 夏季 (4月–10月)：大埔及北區優先，其次沙田、深水埗、油尖旺
const FOCUS_ORDER_WINTER = ["loc15", "loc16", "loc10", "loc6", "loc5"];
const FOCUS_ORDER_SUMMER = ["loc16", "loc15", "loc10", "loc6", "loc5"];

const HKO_WARN_URL = "https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=tc";

const state = {
  data: null,
  selectedDateIso: null, // YYYY-MM-DD (HKT)
  isLiveMode: true,      // true = "依家"
  favorites: new Set(),
  expandedIds: new Set(),
  otherExpanded: false,
  selectedOtherRegion: "新界",
  themeMode: "auto",     // auto | light | dark
  weatherWarnings: null, // object from HKO warnsum API
  weatherCheckedAt: null,
  weatherError: false,
};

/* ---------- Hong Kong Time Helpers ---------- */

function getHKNowParts() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hong_Kong",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(now)) {
    parts[p.type] = p.value;
  }
  const hour = Number(parts.hour === "24" ? "0" : parts.hour);
  const minute = Number(parts.minute);
  const dateIso = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    dateIso,
    timeStr: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

function parseIsoDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const jsDay = dt.getUTCDay(); // 0=Sun..6=Sat
  const isoWeekday = jsDay === 0 ? 7 : jsDay; // 1=Mon..7=Sun
  return { year: y, month: m, day: d, jsDay, isoWeekday, iso };
}

function addDaysIso(iso, deltaDays) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function isWinterMonth(month) {
  return month >= 11 || month <= 3;
}

function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function formatDuration(mins) {
  const m = Math.max(0, Math.round(mins));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h > 0 && rem > 0) return `${h} 小時 ${rem} 分鐘`;
  if (h > 0) return `${h} 小時`;
  return `${rem} 分鐘`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* ---------- Schedule & Status Evaluation ---------- */

function findScheduleBlock(pool, dateInfo) {
  const blocks = pool.schedule_blocks || [];
  if (!blocks.length) return null;

  // 1. Exact date range match (e.g. 2026-11-01 to 2027-03-31, or 2027-02-24 to 2027-04-15)
  for (const b of blocks) {
    if (b.date_ranges && b.date_ranges.length) {
      for (const r of b.date_ranges) {
        if (dateInfo.iso >= r.start && dateInfo.iso <= r.end) {
          return { block: b, inferredSummer: false };
        }
      }
    }
  }

  // 2. Match by month number
  const monthMatches = blocks.filter((b) => (b.months || []).includes(dateInfo.month));
  if (monthMatches.length === 1) {
    return { block: monthMatches[0], inferredSummer: false };
  }
  if (monthMatches.length > 1) {
    // e.g. April split into first half (1-15) and second half (16-30)
    return {
      block: dateInfo.day <= 15 ? monthMatches[0] : monthMatches[monthMatches.length - 1],
      inferredSummer: false,
    };
  }

  // 3. Fallback when previewing summer months (Jun-Oct) while LCSD only displays winter table
  if (!isWinterMonth(dateInfo.month)) {
    const summerBlock = blocks.find((b) => !b.is_closed && (b.months || []).some((m) => m >= 4 && m <= 10));
    if (summerBlock) {
      return { block: summerBlock, inferredSummer: true };
    }
  }

  return { block: blocks[0], inferredSummer: false };
}

function getNoticesForDate(pool, dateIso) {
  const notices = pool.notices || [];
  return notices.filter((n) => {
    if (n.start_iso && n.end_iso) {
      const sDate = n.start_iso.slice(0, 10);
      const eDate = n.end_iso.slice(0, 10);
      return dateIso >= sDate && dateIso <= eDate;
    }
    return false;
  });
}

function evaluatePoolStatus(pool, dateIso, isLiveNow, hkNow) {
  const dateInfo = parseIsoDate(dateIso);
  const found = findScheduleBlock(pool, dateInfo);
  const activeNotices = getNoticesForDate(pool, dateIso);
  const isCleansingDay = pool.cleansing && pool.cleansing.day === dateInfo.isoWeekday;

  if (!found || !found.block) {
    return {
      code: "closed",
      label: "未有時間表",
      detail: "請點擊查看康文署原頁",
      progress: null,
      sessions: [],
      currentSessionIndex: -1,
      isCleansingDay,
      activeNotices,
      note: "",
      inferredSummer: false,
    };
  }

  const block = found.block;
  const rawSessions = block.sessions || [];

  // Closed for maintenance / winter closure
  if (block.is_closed || rawSessions.length === 0) {
    return {
      code: "maint",
      label: "維修暫停",
      detail: block.note || "泳池現正進行維修保養，暫停開放",
      progress: null,
      sessions: [],
      currentSessionIndex: -1,
      isCleansingDay,
      activeNotices,
      note: block.note || "",
      inferredSummer: found.inferredSummer,
    };
  }

  // Build effective sessions for this date (adjust for weekly cleansing day)
  const sessions = rawSessions.map((s, idx) => {
    if (isCleansingDay) {
      if (idx === 0) {
        return { ...s, effectiveEnd: "10:00", cleansingAdjusted: true };
      }
      if (idx === 1) {
        return { ...s, cancelledByCleansing: true };
      }
    }
    return { ...s, effectiveEnd: s.end, cleansingAdjusted: false, cancelledByCleansing: false };
  });

  // Preview mode (future/past date, not "依家")
  if (!isLiveNow) {
    const first = sessions[0];
    const last = sessions[sessions.length - 1];
    if (isCleansingDay) {
      const third = sessions[2];
      const reopenTxt = third ? `第三節 ${third.start} 重開` : "其餘時段暫停";
      return {
        code: "cleaning",
        label: "大清潔日",
        detail: `上午 ${first.start}–10:00 開放，10:00 後大清潔，${reopenTxt}`,
        progress: null,
        sessions,
        currentSessionIndex: -1,
        isCleansingDay: true,
        activeNotices,
        note: block.note || "",
        inferredSummer: found.inferredSummer,
      };
    }
    return {
      code: "open",
      label: "預計開放",
      detail: `全日 ${sessions.length} 節（${first.start} – ${last.end}）`,
      progress: null,
      sessions,
      currentSessionIndex: -1,
      isCleansingDay: false,
      activeNotices,
      note: block.note || "",
      inferredSummer: found.inferredSummer,
    };
  }

  // Live "依家" evaluation using HKT current minutes
  const nowMin = hkNow.minutesOfDay;

  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    if (s.cancelledByCleansing) continue;
    const startMin = timeToMinutes(s.start);
    const endMin = timeToMinutes(s.effectiveEnd || s.end);
    if (nowMin >= startMin && nowMin < endMin) {
      const rem = endMin - nowMin;
      const pct = Math.min(100, Math.max(0, ((nowMin - startMin) / (endMin - startMin)) * 100));
      const endWord = s.cleansingAdjusted ? "大清潔清場" : "清場";
      return {
        code: "open",
        label: "開放中",
        detail: `${s.label} · 距離${endWord}仲有 ${formatDuration(rem)}（${s.effectiveEnd || s.end}）`,
        progress: pct,
        sessions,
        currentSessionIndex: i,
        isCleansingDay,
        activeNotices,
        note: block.note || "",
        inferredSummer: found.inferredSummer,
      };
    }
  }

  // Not currently in an open session — check if in cleansing window
  if (isCleansingDay) {
    const cleanStart = timeToMinutes("10:00");
    const third = sessions[2];
    const cleanEnd = third ? timeToMinutes(third.start) : timeToMinutes("19:00");
    if (nowMin >= cleanStart && nowMin < cleanEnd) {
      const untilReopen = cleanEnd - nowMin;
      return {
        code: "cleaning",
        label: "每週大清潔",
        detail: third
          ? `大清潔暫停中 · ${formatDuration(untilReopen)}後重開（${third.label} ${third.start}）`
          : "大清潔暫停中",
        progress: null,
        sessions,
        currentSessionIndex: -1,
        isCleansingDay: true,
        activeNotices,
        note: block.note || "",
        inferredSummer: found.inferredSummer,
      };
    }
  }

  // Check if before first session or in mid-day break
  const upcoming = sessions.find((s) => !s.cancelledByCleansing && timeToMinutes(s.start) > nowMin);
  if (upcoming) {
    const diff = timeToMinutes(upcoming.start) - nowMin;
    const firstStart = timeToMinutes(sessions[0].start);
    if (nowMin < firstStart) {
      return {
        code: "closed",
        label: "尚未開放",
        detail: `${formatDuration(diff)}後開門（${upcoming.label} ${upcoming.start}）`,
        progress: null,
        sessions,
        currentSessionIndex: -1,
        isCleansingDay,
        activeNotices,
        note: block.note || "",
        inferredSummer: found.inferredSummer,
      };
    }
    return {
      code: "break",
      label: "清場休息",
      detail: `${formatDuration(diff)}後重開（${upcoming.label} ${upcoming.start}）`,
      progress: null,
      sessions,
      currentSessionIndex: -1,
      isCleansingDay,
      activeNotices,
      note: block.note || "",
      inferredSummer: found.inferredSummer,
    };
  }

  // After last session of the day
  return {
    code: "closed",
    label: "今日已閉館",
    detail: `明日首節 ${sessions[0].start} 開放`,
    progress: null,
    sessions,
    currentSessionIndex: -1,
    isCleansingDay,
    activeNotices,
    note: block.note || "",
    inferredSummer: found.inferredSummer,
  };
}

/* ---------- Persistence & Theme ---------- */

function loadPreferences() {
  try {
    const favRaw = localStorage.getItem(STORAGE_KEYS.favorites);
    if (favRaw) {
      JSON.parse(favRaw).forEach((id) => state.favorites.add(id));
    }
    const savedTheme = localStorage.getItem(STORAGE_KEYS.theme);
    if (savedTheme === "light" || savedTheme === "dark" || savedTheme === "auto") {
      state.themeMode = savedTheme;
    }
  } catch (_) {}
  applyTheme();
}

function saveFavorites() {
  try {
    localStorage.setItem(STORAGE_KEYS.favorites, JSON.stringify([...state.favorites]));
  } catch (_) {}
}

function applyTheme() {
  const root = document.documentElement;
  const icon = document.getElementById("themeIcon");
  const btn = document.getElementById("themeToggle");
  if (state.themeMode === "auto") {
    root.removeAttribute("data-theme");
    if (icon) icon.textContent = "◐";
    if (btn) btn.title = "外觀：跟隨系統（點擊切換）";
  } else if (state.themeMode === "dark") {
    root.setAttribute("data-theme", "dark");
    if (icon) icon.textContent = "🌙";
    if (btn) btn.title = "外觀：深色模式（點擊切換）";
  } else {
    root.setAttribute("data-theme", "light");
    if (icon) icon.textContent = "☀️";
    if (btn) btn.title = "外觀：淺色模式（點擊切換）";
  }
}

function cycleTheme() {
  const order = ["auto", "dark", "light"];
  const next = order[(order.indexOf(state.themeMode) + 1) % order.length];
  state.themeMode = next;
  try {
    localStorage.setItem(STORAGE_KEYS.theme, next);
  } catch (_) {}
  applyTheme();
}

/* ---------- Live HKO Weather Warnings & Notice Grouping ---------- */

async function fetchWeatherWarnings() {
  try {
    const resp = await fetch(HKO_WARN_URL, { cache: "no-cache" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    state.weatherWarnings = json && typeof json === "object" ? json : {};
    state.weatherCheckedAt = getHKNowParts().timeStr;
    state.weatherError = false;
  } catch (_) {
    state.weatherError = true;
  }
  if (state.data) renderAll();
}

function getWeatherAlertItems() {
  if (state.weatherError) {
    return {
      severe: false,
      items: [
        {
          level: "info",
          icon: "ℹ️",
          text: "暫時未能連線至香港天文台即時警告，請點擊下方連結查看最新天氣。",
        },
      ],
    };
  }
  if (state.weatherWarnings === null) {
    return {
      severe: false,
      items: [{ level: "info", icon: "⏳", text: "正在檢查香港天文台即時天氣警告…" }],
    };
  }

  const w = state.weatherWarnings;
  const items = [];
  let severe = false;

  // 雷暴警告
  if (w.WTS) {
    severe = true;
    items.push({
      level: "danger",
      icon: "⛈️",
      text: `<strong>雷暴警告生效中</strong>：戶外泳池會暫停開放（室內泳池一般照常開放），出發前請留意最新廣播。`,
    });
  }

  // 熱帶氣旋警告
  if (w.WTCSGNL) {
    const name = w.WTCSGNL.type || w.WTCSGNL.name || "熱帶氣旋警告信號";
    const isHigh = /八|九|十|8|9|10/.test(name);
    severe = severe || isHigh;
    items.push({
      level: isHigh ? "danger" : "warn",
      icon: "🌀",
      text: isHigh
        ? `<strong>${escapeHtml(name)}生效中</strong>：所有公眾游泳池暫停開放。`
        : `<strong>${escapeHtml(name)}生效中</strong>：戶外泳池或因天氣轉壞隨時暫停開放。`,
    });
  }

  // 暴雨警告
  if (w.WRAIN) {
    const name = w.WRAIN.type || w.WRAIN.name || "暴雨警告信號";
    const isRedBlack = /紅|黑/.test(name);
    severe = severe || isRedBlack;
    items.push({
      level: isRedBlack ? "danger" : "warn",
      icon: "🌧️",
      text: isRedBlack
        ? `<strong>${escapeHtml(name)}生效中</strong>：公眾游泳池有機會暫停開放，出發前請致電確認。`
        : `<strong>${escapeHtml(name)}生效中</strong>：請留意天氣變化及雷暴警告。`,
    });
  }

  // 寒冷 / 酷熱提示
  if (w.WCOLD) {
    items.push({
      level: "info",
      icon: "🥶",
      text: `<strong>寒冷天氣警告生效中</strong>：建議優先選擇設有暖水設施或室內泳池。`,
    });
  }
  if (w.WHOT) {
    items.push({
      level: "info",
      icon: "🥵",
      text: `<strong>酷熱天氣警告生效中</strong>：戶外游泳請注意防曬及補充水分。`,
    });
  }

  if (items.length === 0) {
    items.push({
      level: "ok",
      icon: "✅",
      text: `天文台現時無雷暴、暴雨或風球警告（即時）`,
    });
  }

  return { severe, items };
}

function collectFocusNoticesGrouped(focusPools, baseDateIso) {
  const endWindowIso = addDaysIso(baseDateIso, 7);
  const todayRaw = [];
  const upcomingRaw = [];

  for (const p of focusPools) {
    for (const n of p.notices || []) {
      if (!n.start_iso || !n.end_iso) continue;
      const sDate = n.start_iso.slice(0, 10);
      const eDate = n.end_iso.slice(0, 10);
      if (baseDateIso >= sDate && baseDateIso <= eDate) {
        todayRaw.push({ pool: p, notice: n, sDate, eDate });
      } else if (sDate > baseDateIso && sDate <= endWindowIso) {
        upcomingRaw.push({ pool: p, notice: n, sDate, eDate });
      }
    }
  }

  // Group multi-day identical notices (e.g. 5-day competition at same pool & facility)
  function groupList(list) {
    const map = new Map();
    for (const item of list) {
      const key = `${item.pool.id}|${item.notice.facility}|${item.notice.reason}|${item.notice.remark || ""}`;
      if (!map.has(key)) {
        map.set(key, {
          poolName: item.pool.name,
          district: item.pool.district_name,
          facility: item.notice.facility,
          reason: item.notice.reason,
          startDate: item.sDate,
          endDate: item.eDate,
          startTime: item.notice.start_iso.slice(11, 16),
          endTime: item.notice.end_iso.slice(11, 16),
          count: 1,
        });
      } else {
        const g = map.get(key);
        if (item.sDate < g.startDate) g.startDate = item.sDate;
        if (item.eDate > g.endDate) g.endDate = item.eDate;
        g.count += 1;
      }
    }
    return [...map.values()].sort((a, b) => a.startDate.localeCompare(b.startDate));
  }

  return {
    today: groupList(todayRaw),
    upcoming: groupList(upcomingRaw),
  };
}

function formatShortDate(iso) {
  const info = parseIsoDate(iso);
  return `${info.month}/${info.day}`;
}

function renderAlertHub(focusPools, selectedDateIso) {
  const hubSection = document.getElementById("alertHubSection");
  const weather = getWeatherAlertItems();
  const grouped = collectFocusNoticesGrouped(focusPools, selectedDateIso);

  const weatherHtml = weather.items
    .map(
      (it) => `
      <div class="weather-pill ${it.level}">
        <span aria-hidden="true">${it.icon}</span>
        <div>${it.text}</div>
      </div>
    `
    )
    .join("");

  let closureHtml = "";
  const formatNoticeLine = (g) => {
    const dateRange =
      g.startDate === g.endDate
        ? formatShortDate(g.startDate)
        : `${formatShortDate(g.startDate)}–${formatShortDate(g.endDate)}`;
    return `
      <li>
        <strong>${escapeHtml(g.poolName)}</strong>（${escapeHtml(g.district)}）·
        ${escapeHtml(dateRange)} ${escapeHtml(g.startTime)}–${escapeHtml(g.endTime)}：
        ${escapeHtml(g.facility)}（${escapeHtml(g.reason)}）
      </li>
    `;
  };

  if (grouped.today.length > 0) {
    closureHtml = `
      <div class="closure-block has-today">
        <div class="closure-subhead">📣 當日場地租借／局部暫停開放（常用 5 區）</div>
        <ul class="closure-list">${grouped.today.map(formatNoticeLine).join("")}</ul>
        ${
          grouped.upcoming.length > 0
            ? `<div class="closure-subhead" style="margin-top:8px;">🗓️ 未來 7 日預告</div>
               <ul class="closure-list">${grouped.upcoming.slice(0, 4).map(formatNoticeLine).join("")}</ul>`
            : ""
        }
      </div>
    `;
  } else if (grouped.upcoming.length > 0) {
    closureHtml = `
      <div class="closure-block">
        <div class="closure-subhead">🗓️ 常用 5 區當日無場地租借封池｜未來 7 日預告：</div>
        <ul class="closure-list">${grouped.upcoming.slice(0, 4).map(formatNoticeLine).join("")}</ul>
      </div>
    `;
  } else {
    closureHtml = `
      <div class="closure-block">
        ✅ 常用 5 區當日及未來 7 日暫無場地租借、比賽或局部暫停開放公告。
      </div>
    `;
  }

  const checkedTxt = state.weatherCheckedAt ? `天氣更新：${state.weatherCheckedAt}` : "";

  hubSection.classList.remove("hidden");
  hubSection.innerHTML = `
    <div class="alert-hub ${weather.severe ? "has-severe-weather" : ""}">
      <div class="alert-hub-header">
        <h2 class="alert-hub-title">⚡ 突發天氣及臨時關閉／場地租借</h2>
        <button class="alert-refresh-btn" id="refreshWeatherBtn" type="button" title="即時重新檢查天文台警告">
          🔄 更新天氣
        </button>
      </div>
      <div class="weather-status-row">${weatherHtml}</div>
      ${closureHtml}
      <div class="alert-hub-links">
        <div class="alert-hub-links-group">
          <a href="https://www.lcsd.gov.hk/tc/beach/arrangements_under_thunderstorm_warning.html" target="_blank" rel="noopener noreferrer">雷暴開放安排 ↗</a>
          <a href="https://www.lcsd.gov.hk/tc/news.html" target="_blank" rel="noopener noreferrer">康文署最新新聞公報 ↗</a>
        </div>
        <span>${escapeHtml(checkedTxt)}</span>
      </div>
    </div>
  `;

  const refreshBtn = document.getElementById("refreshWeatherBtn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      refreshBtn.textContent = "更新中…";
      fetchWeatherWarnings();
    });
  }
}

/* ---------- Rendering ---------- */

function renderDatePills() {
  const hkNow = getHKNowParts();
  const wrap = document.getElementById("datePills");
  const customInput = document.getElementById("customDateInput");
  const pickerBtn = customInput.closest(".date-picker-btn");

  const presets = [];
  for (let i = 0; i < 6; i++) {
    const iso = addDaysIso(hkNow.dateIso, i);
    const info = parseIsoDate(iso);
    let label = `星期${WEEKDAY_NAMES[info.jsDay]}`;
    let sub = `${info.month}/${info.day}`;
    if (i === 0) {
      label = "依家";
      sub = `今日 ${info.month}/${info.day}`;
    } else if (i === 1) {
      label = "聽日";
      sub = `週${WEEKDAY_NAMES[info.jsDay]} ${info.month}/${info.day}`;
    }
    presets.push({ iso, isLive: i === 0, label, sub });
  }

  let matchedPreset = false;
  wrap.innerHTML = presets
    .map((p) => {
      const isActive = (p.isLive && state.isLiveMode) || (!state.isLiveMode && !p.isLive && state.selectedDateIso === p.iso);
      if (isActive) matchedPreset = true;
      return `
        <button class="date-pill ${isActive ? "active" : ""}" type="button" data-date="${p.iso}" data-live="${p.isLive ? "1" : "0"}">
          <span>${p.label}</span>
          <span class="pill-sub">${p.sub}</span>
        </button>
      `;
    })
    .join("");

  customInput.value = state.selectedDateIso;
  pickerBtn.classList.toggle("active", !matchedPreset);

  wrap.querySelectorAll(".date-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedDateIso = btn.dataset.date;
      state.isLiveMode = btn.dataset.live === "1";
      renderAll();
    });
  });
}

function buildPoolCardHtml(pool, status, showDistrictLabel = false) {
  const isStarred = state.favorites.has(pool.id);
  const isExpanded = state.expandedIds.has(pool.id);
  const badgeClass = `badge-${status.code}`;

  const tags = [];
  if (pool.has_heated) {
    const heatTxt = pool.heated_summary && pool.heated_summary.length
      ? `暖水：${pool.heated_summary.slice(0, 2).join("、")}`
      : "暖水設施";
    tags.push(`<span class="tag tag-heated">🔥 ${escapeHtml(heatTxt)}</span>`);
  }
  if (pool.has_indoor) {
    tags.push(`<span class="tag tag-indoor">室內池</span>`);
  }
  if (pool.has_main_pool) {
    tags.push(`<span class="tag">主池</span>`);
  }
  if (pool.cleansing && pool.cleansing.day_text) {
    const cleanClass = status.isCleansingDay ? "tag tag-cleaning-warn" : "tag";
    tags.push(`<span class="${cleanClass}">清潔：${escapeHtml(pool.cleansing.day_text.replace("逢", ""))}</span>`);
  }

  let progressHtml = "";
  if (status.progress !== null) {
    progressHtml = `
      <div class="progress-track" aria-hidden="true">
        <div class="progress-fill" style="width:${status.progress.toFixed(1)}%"></div>
      </div>
    `;
  }

  let inlineNoticeHtml = "";
  if (status.activeNotices.length > 0) {
    const n = status.activeNotices[0];
    const extra = status.activeNotices.length > 1 ? `（共 ${status.activeNotices.length} 則通告）` : "";
    inlineNoticeHtml = `
      <div class="card-notice">
        <strong>⚠️ 康文署通告${extra}：</strong>${escapeHtml(n.facility)} — ${escapeHtml(n.reason)}（${escapeHtml(n.period)}）
      </div>
    `;
  }

  let openNoteHtml = "";
  if (status.note && status.code !== "maint") {
    const shortNote = status.note.length > 90 ? status.note.slice(0, 90) + "…" : status.note;
    openNoteHtml = `<div class="card-open-note">${escapeHtml(shortNote)}</div>`;
  }
  if (status.inferredSummer) {
    openNoteHtml += `<div class="card-open-note">※ 參考夏季標準時段（康文署將於接近夏季時更新正式時間表）</div>`;
  }

  // Details drawer
  let detailsHtml = "";
  if (isExpanded) {
    const sessionsHtml = status.sessions.length
      ? status.sessions
          .map((s, idx) => {
            const cls = idx === status.currentSessionIndex ? "current" : s.cancelledByCleansing ? "cancelled" : "";
            const endStr = s.effectiveEnd || s.end;
            const suffix = s.cancelledByCleansing
              ? "（大清潔暫停）"
              : s.cleansingAdjusted
              ? "（10:00 起大清潔）"
              : "";
            return `
              <div class="session-row ${cls}">
                <span>${escapeHtml(s.label)}</span>
                <span>${escapeHtml(s.start)} – ${escapeHtml(endStr)}${suffix}</span>
              </div>
            `;
          })
          .join("")
      : `<div class="session-row"><span>${escapeHtml(status.detail)}</span></div>`;

    const noticesDetailHtml =
      pool.notices && pool.notices.length
        ? `
          <div class="detail-block">
            <div class="detail-label">康文署暫停開放公告（未來 30 日）</div>
            ${pool.notices
              .slice(0, 6)
              .map(
                (n) => `
                <div class="notice-item">
                  <div><strong>${escapeHtml(n.period)}</strong></div>
                  <div>設施：${escapeHtml(n.facility)}｜原因：${escapeHtml(n.reason)}</div>
                  ${n.remark ? `<div>${escapeHtml(n.remark.replace(/\n/g, " · "))}</div>` : ""}
                </div>
              `
              )
              .join("")}
          </div>
        `
        : "";

    const mapsUrl =
      pool.lat && pool.lng
        ? `https://www.google.com/maps/search/?api=1&query=${pool.lat},${pool.lng}`
        : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pool.name + " " + pool.address)}`;

    const telClean = (pool.phone || "").split(/[，,]/)[0].replace(/\s+/g, "");

    detailsHtml = `
      <div class="card-details">
        <div class="detail-block">
          <div class="detail-label">開放節次</div>
          <div class="session-list">${sessionsHtml}</div>
        </div>

        ${
          pool.cleansing && pool.cleansing.day_text
            ? `
          <div class="detail-block">
            <div class="detail-label">每週大清潔</div>
            <div>${escapeHtml(pool.cleansing.day_text)}${
                pool.cleansing.alt_day_text ? `（如遇公眾假期順延至${escapeHtml(pool.cleansing.alt_day_text)}）` : ""
              } · 上午 10:00 至第二節結束</div>
          </div>
        `
            : ""
        }

        ${
          pool.annual_maintenance
            ? `
          <div class="detail-block">
            <div class="detail-label">每年維修期</div>
            <div>${escapeHtml(pool.annual_maintenance).replace(/\n/g, "<br/>")}</div>
          </div>
        `
            : ""
        }

        ${noticesDetailHtml}

        ${
          pool.facilities && pool.facilities.length
            ? `
          <div class="detail-block">
            <div class="detail-label">設施詳情（^ 為暖水設施）</div>
            <ul class="facility-list">
              ${pool.facilities.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}
            </ul>
          </div>
        `
            : ""
        }

        <div class="detail-block">
          <div class="detail-label">地址及聯絡</div>
          <div>${escapeHtml(pool.address)}</div>
          ${pool.phone ? `<div>電話：${escapeHtml(pool.phone)}</div>` : ""}
        </div>

        <div class="detail-links">
          <a class="detail-link-btn" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">📍 Google 地圖</a>
          ${telClean ? `<a class="detail-link-btn" href="tel:${escapeHtml(telClean)}">📞 致電泳池</a>` : ""}
          <a class="detail-link-btn" href="${escapeHtml(pool.source_url)}" target="_blank" rel="noopener noreferrer">🏛️ 康文署原頁</a>
        </div>
      </div>
    `;
  }

  return `
    <article class="pool-card status-${status.code}" data-pool-id="${escapeHtml(pool.id)}">
      <div class="card-main" data-action="toggle-expand">
        <div class="card-top-row">
          <div class="pool-title-block">
            <h3 class="pool-name">${escapeHtml(pool.name)}</h3>
            ${showDistrictLabel ? `<div class="pool-sub-district">${escapeHtml(pool.region)} · ${escapeHtml(pool.district_name)}</div>` : ""}
          </div>
          <div class="card-actions">
            <span class="status-badge ${badgeClass}">
              <span class="status-dot"></span>
              ${escapeHtml(status.label)}
            </span>
            <button class="star-btn ${isStarred ? "starred" : ""}" type="button" data-action="toggle-star" aria-label="${isStarred ? "取消收藏" : "加入收藏"}" title="${isStarred ? "取消收藏" : "收藏置頂"}">
              ${isStarred ? "★" : "☆"}
            </button>
          </div>
        </div>

        <div class="status-detail">${escapeHtml(status.detail)}</div>
        ${progressHtml}
        <div class="tags-row">${tags.join("")}</div>
        ${inlineNoticeHtml}
        ${openNoteHtml}
        <div class="expand-hint">${isExpanded ? "收起詳情 ▲" : "查看時間表及詳情 ▾"}</div>
      </div>
      ${detailsHtml}
    </article>
  `;
}

function attachCardHandlers(container) {
  container.querySelectorAll(".pool-card").forEach((card) => {
    const poolId = card.dataset.poolId;
    const starBtn = card.querySelector('[data-action="toggle-star"]');
    const mainArea = card.querySelector('[data-action="toggle-expand"]');

    if (starBtn) {
      starBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.favorites.has(poolId)) {
          state.favorites.delete(poolId);
        } else {
          state.favorites.add(poolId);
        }
        saveFavorites();
        renderAll();
      });
    }

    if (mainArea) {
      mainArea.addEventListener("click", () => {
        if (state.expandedIds.has(poolId)) {
          state.expandedIds.delete(poolId);
        } else {
          state.expandedIds.add(poolId);
        }
        renderAll();
      });
    }
  });
}

function renderAll() {
  if (!state.data) return;

  const hkNow = getHKNowParts();
  if (!state.selectedDateIso) {
    state.selectedDateIso = hkNow.dateIso;
  }

  const targetInfo = parseIsoDate(state.selectedDateIso);
  const winter = isWinterMonth(targetInfo.month);
  const focusOrder = winter ? FOCUS_ORDER_WINTER : FOCUS_ORDER_SUMMER;
  const priorityIds = winter ? new Set(["loc15"]) : new Set(["loc16", "loc15"]);

  // Header clock & season pill
  const clockLine = document.getElementById("liveClockLine");
  clockLine.textContent = state.isLiveMode
    ? `香港時間 ${hkNow.year}年${hkNow.month}月${hkNow.day}日（週${WEEKDAY_NAMES[parseIsoDate(hkNow.dateIso).jsDay]}）${hkNow.timeStr}`
    : `預覽日期：${targetInfo.year}年${targetInfo.month}月${targetInfo.day}日（星期${WEEKDAY_NAMES[targetInfo.jsDay]}）`;

  const seasonBadge = document.getElementById("seasonBadge");
  seasonBadge.textContent = winter
    ? "❄️ 冬季時段（11–3月）· 北區優先"
    : "☀️ 夏季時段（4–10月）· 大埔及北區優先";

  renderDatePills();

  // Evaluate all pools once
  const statusMap = new Map();
  for (const pool of state.data.pools) {
    statusMap.set(pool.id, evaluatePoolStatus(pool, state.selectedDateIso, state.isLiveMode, hkNow));
  }

  // Focus 5 districts stats
  const focusPools = state.data.pools.filter((p) => p.is_focus_district);
  const focusOpenCount = focusPools.filter((p) => statusMap.get(p.id).code === "open").length;
  document.getElementById("openSummary").textContent = state.isLiveMode
    ? `常用 5 區現正開放 ${focusOpenCount} / ${focusPools.length} 個泳池`
    : `常用 5 區預計開放 ${focusOpenCount} / ${focusPools.length} 個泳池`;

  // Live Weather + Emergency Closure / Venue Booking Hub (directly above Focus 5 Districts)
  renderAlertHub(focusPools, state.selectedDateIso);

  // Favorites section
  const favPools = state.data.pools.filter((p) => state.favorites.has(p.id));
  const favSection = document.getElementById("favoritesSection");
  const favGrid = document.getElementById("favoritesGrid");
  if (favPools.length > 0) {
    favSection.classList.remove("hidden");
    document.getElementById("favoritesCount").textContent = `${favPools.length} 個已置頂`;
    favGrid.innerHTML = favPools.map((p) => buildPoolCardHtml(p, statusMap.get(p.id), true)).join("");
    attachCardHandlers(favGrid);
  } else {
    favSection.classList.add("hidden");
  }

  // Focus 5 Districts section
  const focusSection = document.getElementById("focusSection");
  const focusContainer = document.getElementById("focusDistrictsContainer");
  focusSection.classList.remove("hidden");
  document.getElementById("focusMeta").textContent = winter ? "冬季排序" : "夏季排序";

  const districtById = new Map(state.data.districts.map((d) => [d.id, d]));
  focusContainer.innerHTML = focusOrder
    .map((distId) => {
      const dist = districtById.get(distId);
      if (!dist) return "";
      const pools = state.data.pools.filter((p) => p.district_id === distId);
      const openCnt = pools.filter((p) => statusMap.get(p.id).code === "open").length;
      const isPriority = priorityIds.has(distId);
      return `
        <div class="district-group">
          <div class="district-header">
            <div class="district-title-wrap">
              <h3 class="district-title">${escapeHtml(dist.name)}</h3>
              <span class="district-region-tag">${escapeHtml(dist.region)}</span>
              ${isPriority ? `<span class="priority-tag">${winter ? "冬季優先" : "夏季優先"}</span>` : ""}
            </div>
            <span class="district-count">${openCnt}/${pools.length} ${state.isLiveMode ? "開放中" : "開放"}</span>
          </div>
          <div class="cards-grid">
            ${pools.map((p) => buildPoolCardHtml(p, statusMap.get(p.id), false)).join("")}
          </div>
        </div>
      `;
    })
    .join("");
  attachCardHandlers(focusContainer);

  // Other 13 Districts section
  const otherSection = document.getElementById("otherSection");
  otherSection.classList.remove("hidden");
  const otherPools = state.data.pools.filter((p) => !p.is_focus_district);
  const otherOpen = otherPools.filter((p) => statusMap.get(p.id).code === "open").length;
  document.getElementById("otherMeta").textContent = state.otherExpanded
    ? `共 ${otherPools.length} 個泳池（${otherOpen} 個開放）`
    : `點擊展開查看（現時 ${otherOpen}/${otherPools.length} 個開放）`;

  const otherToggle = document.getElementById("otherToggle");
  const otherContent = document.getElementById("otherContent");
  otherToggle.setAttribute("aria-expanded", String(state.otherExpanded));
  otherContent.classList.toggle("hidden", !state.otherExpanded);

  if (state.otherExpanded) {
    const regions = ["新界", "九龍", "香港島"];
    const regionTabs = document.getElementById("regionTabs");
    regionTabs.innerHTML = regions
      .map(
        (r) => `
        <button class="region-tab ${state.selectedOtherRegion === r ? "active" : ""}" type="button" data-region="${r}">
          ${r}
        </button>
      `
      )
      .join("");
    regionTabs.querySelectorAll(".region-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedOtherRegion = btn.dataset.region;
        renderAll();
      });
    });

    const otherDistricts = state.data.districts.filter(
      (d) => !d.focus && d.region === state.selectedOtherRegion
    );
    const otherContainer = document.getElementById("otherDistrictsContainer");
    otherContainer.innerHTML = otherDistricts
      .map((dist) => {
        const pools = state.data.pools.filter((p) => p.district_id === dist.id);
        const openCnt = pools.filter((p) => statusMap.get(p.id).code === "open").length;
        return `
          <div class="district-group">
            <div class="district-header">
              <div class="district-title-wrap">
                <h3 class="district-title">${escapeHtml(dist.name)}</h3>
                <span class="district-region-tag">${escapeHtml(dist.region)}</span>
              </div>
              <span class="district-count">${openCnt}/${pools.length} ${state.isLiveMode ? "開放中" : "開放"}</span>
            </div>
            <div class="cards-grid">
              ${pools.map((p) => buildPoolCardHtml(p, statusMap.get(p.id), false)).join("")}
            </div>
          </div>
        `;
      })
      .join("");
    attachCardHandlers(otherContainer);
  }

  // Footer updated timestamp
  const updatedLine = document.getElementById("dataUpdatedLine");
  updatedLine.textContent = `資料來源：康樂及文化事務署（LCSD）｜最後更新：${state.data.updated_at_display || state.data.updated_at}`;
}

/* ---------- Bootstrap ---------- */

async function init() {
  loadPreferences();

  document.getElementById("themeToggle").addEventListener("click", cycleTheme);

  document.getElementById("otherToggle").addEventListener("click", () => {
    state.otherExpanded = !state.otherExpanded;
    renderAll();
  });

  document.getElementById("customDateInput").addEventListener("change", (e) => {
    if (e.target.value) {
      const hkNow = getHKNowParts();
      state.selectedDateIso = e.target.value;
      state.isLiveMode = e.target.value === hkNow.dateIso;
      renderAll();
    }
  });

  try {
    const resp = await fetch("./data/pools.json", { cache: "no-cache" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    state.data = await resp.json();
    state.selectedDateIso = getHKNowParts().dateIso;
    state.isLiveMode = true;

    document.getElementById("loadingState").classList.add("hidden");
    renderAll();
    fetchWeatherWarnings();

    // Refresh live countdown every 30 seconds
    setInterval(() => {
      if (state.isLiveMode) {
        renderAll();
      }
    }, 30000);

    // Refresh live HKO weather warnings every 5 minutes
    setInterval(fetchWeatherWarnings, 5 * 60 * 1000);
  } catch (err) {
    document.getElementById("loadingState").innerHTML = `
      <p>載入泳池資料失敗（${escapeHtml(err.message)}），請稍後重試。</p>
    `;
  }
}

document.addEventListener("DOMContentLoaded", init);
