/* =============================================================================
 * ai_predict.js — Mô hình AI Dự đoán & Đề xuất Giải pháp (100% client-side)
 * Historical Analog Forecasting cho Smart Greenhouse Đà Lạt.
 *   - So khớp cùng ngày/tháng ±3 ngày qua mọi năm trong data/dalat_dataset.json.
 *   - Bảng đối chiếu lịch sử cùng ngày + dự báo +1h/+3h/+6h (độ ẩm đất, ánh sáng lux)
 *     kết hợp giá trị live Firebase GH-NODE-01.
 *   - Đề xuất vận hành (tưới bơm + quạt) + nút
 *     "Áp dụng giải pháp AI ngay" đẩy actuators.desired + chế độ/AI lên Firebase.
 * Không cần server Python/MySQL. Tương thích GitHub Pages + Dark Mode hiện có.
 * =========================================================================== */
(function () {
  'use strict';

  var FIREBASE_BASE = 'https://smart-greenhouse-8c1c8-default-rtdb.asia-southeast1.firebasedatabase.app';
  var DEVICE_ROOT = '/greenhouse/devices/GH-NODE-01';
  var SOIL_TARGET_LO = 55, SOIL_TARGET_HI = 65;     // % mục tiêu tưới
  var ANALOG_DAYS = 3;                              // ±3 ngày

  function $(id) { return document.getElementById(id); }
  function num(v) { v = Number(v); return Number.isFinite(v) ? v : null; }
  function round(v, d) { if (v === null || v === undefined || !Number.isFinite(Number(v))) return null; var p = Math.pow(10, d || 0); return Math.round(Number(v) * p) / p; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // ---------- lấy state analytics đã có ----------
  function S() { return (window.__SG_ANALYTICS_STATE__ || window.state || {}); }
  function daily() { var st = S(); return Array.isArray(st.daily) ? st.daily : []; }
  function hourly() {
    // nếu dataset có hourly dùng nó; nếu không, dùng sample_rows + daily
    var st = S(); var summary = st.summary || {};
    if (Array.isArray(st.hourly)) return st.hourly;
    if (Array.isArray(summary.hourly)) return summary.hourly;
    return [];
  }
  function currentLive() {
    var st = S(); var t = st.liveTelemetry || st.telemetry || st.live || {};
    var soil = t.soil || {}; var light = t.light || {};
    return {
      soilPct: num(soil.moisturePct != null ? soil.moisturePct : st.soil),
      soilRaw: num(soil.rawAdc != null ? soil.rawAdc : st.soilRaw),
      lux: num(light.lux != null ? light.lux : st.lux),
      ts: num(t.ts || st.lastSeen)
    };
  }

  // ---------- chọn ngày đích (mặc định hôm nay / filterToday 05/12) ----------
  function targetDate() {
    var st = S(); var f = st.filters || {};
    var chosen = st.aiDate || f.start || '';
    var d = chosen ? new Date(chosen + 'T00:00:00') : new Date();
    if (isNaN(d.getTime())) d = new Date();
    return d;
  }

  // ---------- so khớp cùng ngày/tháng ±N ngày qua mọi năm ----------
  // Parse robust: ISO hoặc 'YYYY-MM-DD HH:mm:ss' / 'YYYY-MM-DD' / Date / ms.
  // Tách rõ month(1..12) & day(1..31); KHÔNG nhầm DD/MM vs MM/DD.
  function _dateParts(x) {
    if (x === null || x === undefined) return null;
    if (x instanceof Date) { if (isNaN(x.getTime())) return null; return { month: x.getMonth() + 1, day: x.getDate(), year: x.getFullYear(), hour: x.getHours(), ms: x.getTime() }; }
    if (typeof x === 'number') { var dn = new Date(x); if (isNaN(dn.getTime())) return null; return { month: dn.getMonth() + 1, day: dn.getDate(), year: dn.getFullYear(), hour: dn.getHours(), ms: dn.getTime() }; }
    var s = String(x).trim(); if (!s) return null;
    s = s.replace(/^\uFEFF/, '');
    // định dạng năm trước (YYYY-MM-DD / YYYY/MM/DD) -> KHÔNG nhầm DD/MM
    var m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?(?:Z|[+-]\d{1,2}:?\d{2})?)?/);
    if (m) {
      var year = +m[1], month = +m[2], day = +m[3];
      var hour = m[4] != null ? +m[4] : 0, min = m[5] != null ? +m[5] : 0, sec = m[6] != null ? +m[6] : 0;
      if (month < 1 || month > 12 || day < 1 || day > 31) return null;
      var dd = new Date(year, month - 1, day, hour, min, sec);
      if (isNaN(dd.getTime())) return null;
      return { month: month, day: day, year: year, hour: hour, ms: dd.getTime() };
    }
    var t = Date.parse(s.replace(' ', 'T'));
    if (isNaN(t)) return null; var d = new Date(t);
    return { month: d.getMonth() + 1, day: d.getDate(), year: d.getFullYear(), hour: d.getHours(), ms: t };
  }
  function _recDate(row) {
    return _dateParts(row.recorded_at || row.recordedAt || row.date || row.day || row.timestamp || row.created_at || row.time || '');
  }
  function _recTs(row) { var p = _recDate(row); return p ? p.ms : NaN; }

  function dayOfYearDistance(a, b) {
    var pa = _dateParts(a), pb = _dateParts(b); if (!pa || !pb) return 999;
    var da = new Date(2001, pa.month - 1, pa.day).getTime();
    var db = new Date(2001, pb.month - 1, pb.day).getTime();
    var diff = Math.abs(da - db) / 86400000;
    return Math.min(diff, 365 - diff);
  }
  function yearsInData() {
    var ys = {};
    daily().forEach(function (r) { var p = _recDate(r); var y = p ? p.year : (num(r.year_no) || null); if (y) ys[y] = true; });
    hourly().forEach(function (r) { var p = _recDate(r); var y = p ? p.year : null; if (y) ys[y] = true; });
    return Object.keys(ys).map(Number).sort();
  }

  // ---------- mở rộng ±3 -> ±7 -> cùng tháng -> không bao giờ 0 ----------
  function analogSamples(target) {
    var H = hourly(); var D = daily();
    var pool = H.length ? H : D;
    var withDate = pool.filter(function (r) { return !!_recDate(r); });
    function filterBy(t, days) { return withDate.filter(function (r) { return dayOfYearDistance(t, _recTs(r)) <= days; }); }
    function filterByMonth(t) {
      var tp = _dateParts(t); if (!tp) return [];
      return withDate.filter(function (r) { var p = _recDate(r); return p && p.month === tp.month; });
    }
    var t = (target instanceof Date) ? target.getTime() : _dateParts(target).ms;
    var picked = filterBy(t, ANALOG_DAYS); if (picked.length) return picked;
    picked = filterBy(t, 7); if (picked.length) return picked;
    picked = filterByMonth(t); if (picked.length) return picked;
    return withDate.slice();   // không bao giờ 0 nếu dataset có dữ liệu
  }

  function avg(arr, key) { var v = arr.map(function (r) { return num(r[key]); }).filter(function (x) { return x !== null; }); return v.length ? v.reduce(function (a, b) { return a + b; }, 0) / v.length : null; }

  // tổng hợp bảng đối chiếu
  function buildCompare(target) {
    var samples = analogSamples(target);
    var tempKey = samples.length && samples[0].temperature_c != null ? 'temperature_c' : 'avg_temp_c';
    var humKey = samples.length && samples[0].humidity_pct != null ? 'humidity_pct' : 'avg_humidity_pct';
    var rainKey = samples.length && samples[0].precipitation_mm != null ? 'precipitation_mm' : 'total_precipitation_mm';
    var temps = samples.map(function (r) { return num(r[tempKey]); }).filter(function (x) { return x !== null; });
    var perYear = {};
    samples.forEach(function (r) {
      var _p = _recDate(r); var y = _p ? _p.year : (num(r.year_no) || 0);
      if (!perYear[y]) perYear[y] = { temp: [], hum: [], rain: [], count: 0 };
      var tv = num(r[tempKey]); if (tv !== null) perYear[y].temp.push(tv);
      var hv = num(r[humKey]); if (hv !== null) perYear[y].hum.push(hv);
      var rv = num(r[rainKey]); if (rv !== null) perYear[y].rain.push(rv);
      perYear[y].count++;
    });
    var rows = Object.keys(perYear).map(Number).sort().map(function (y) {
      var g = perYear[y];
      var t = g.temp, mn = t.length ? Math.min.apply(null, t) : null, mx = t.length ? Math.max.apply(null, t) : null;
      var mean = t.length ? t.reduce(function (a, b) { return a + b; }, 0) / t.length : null;
      return {
        year: y,
        tempAvg: round(mean, 1), tempMin: round(mn, 1), tempMax: round(mx, 1),
        humAvg: round(g.hum.length ? g.hum.reduce(function (a, b) { return a + b; }, 0) / g.hum.length : null, 1),
        rainAvg: round(g.rain.length ? g.rain.reduce(function (a, b) { return a + b; }, 0) / g.rain.length : null, 1),
        count: g.count
      };
    });
    return {
      samples: samples,
      perYear: rows,
      totalSamples: samples.length,
      tempAvg: round(temps.length ? temps.reduce(function (a, b) { return a + b; }, 0) / temps.length : null, 1),
      tempMin: temps.length ? round(Math.min.apply(null, temps), 1) : null,
      tempMax: temps.length ? round(Math.max.apply(null, temps), 1) : null,
      humAvg: round(avg(samples, humKey), 1),
      rainAvg: round(avg(samples, rainKey), 2),
      years: yearsInData()
    };
  }

  // ---------- đường cong hourly theo giờ cùng kỳ + tốc độ biến thiên ----------
  function hourlyCurve(samples, key, isDailyFallback) {
    var buckets = []; for (var h = 0; h < 24; h++) buckets.push([]);
    samples.forEach(function (r) {
      var p = _recDate(r); var v = num(r[key]);
      if (!p || v === null) {
        // daily aggregate: rải đều 24h khi không có giờ
        if (isDailyFallback && v !== null) { for (var hh = 0; hh < 24; hh++) buckets[hh].push(v); }
        return;
      }
      buckets[p.hour].push(v);
    });
    return buckets.map(function (b, h) { return { hour: h, value: b.length ? round(b.reduce(function (a, x) { return a + x; }, 0) / b.length, 2) : null, count: b.length }; });
  }

  function curveFor(samples, keys) {
    // keys: {temp,hum,lux,soil} ánh xạ field
    for (var i = 0; i < keys.length; i++) {
      var curve = hourlyCurve(samples, keys[i], samples.length && samples[0].avg_temp_c != null);
      if (curve.some(function (c) { return c.value !== null; })) return curve;
    }
    return hourlyCurve(samples, keys[0], true);
  }

  // dự báo +h từ đường cong + giá trị hiện tại
  function forecastAt(curve, currentHour, currentVal, offsetHours, trendPerHour) {
    var targetHour = ((currentHour + offsetHours) % 24 + 24) % 24;
    var slot = curve[targetHour];
    var hist = slot && slot.value !== null ? slot.value : null;
    var cur = currentVal !== null ? currentVal : hist;
    if (cur === null && hist === null) return null;
    // kết hợp: nửa đường cong lịch sử + nửa ngoại suy hiện tại theo trend
    var base = hist !== null && cur !== null ? (hist + cur) / 2 : (hist !== null ? hist : cur);
    var trend = (trendPerHour || 0) * offsetHours;
    return round(clamp(base + trend, -9999, 99999), 1);
  }

  function trendPerHour(curve, currentHour, currentVal) {
    // so sánh giờ hiện tại với giờ trước trên đường cong lịch sử
    var now = curve[currentHour]; var prev = curve[(currentHour - 1 + 24) % 24];
    var hNow = now && now.value !== null ? now.value : currentVal;
    var hPrev = prev && prev.value !== null ? prev.value : null;
    if (hNow === null || hPrev === null) return 0;
    return clamp(hNow - hPrev, -5, 5);
  }

  // ---------- độ ẩm đất: tốc độ khô + thời gian bơm ----------
  function soilHistoricalDryingPerHour(samples) {
    // đất khô: rawAdc... dùng soil_moisture_m3m3*100 hoặc soil moisture; ước lượng %/h
    var curve = curveFor(samples, ['soil_moisture_m3m3', 'soil_moisture_pct', 'avg_soil_moisture_m3m3']);
    var vals = curve.filter(function (c) { return c.value !== null; }).map(function (c) { return c.value; });
    if (vals.length < 2) return 0.8; // mặc định Đà Lạt ~khô ban ngày
    // nếu dạng m3/m3 nhân 100
    var scale = (vals.reduce(function (a, b) { return a + b; }, 0) / vals.length) < 1.5 ? 100 : 1;
    var day = vals.slice(7, 19); var night = vals.slice(0, 6).concat(vals.slice(19));
    var dayMean = day.length ? day.reduce(function (a, b) { return a + b; }, 0) / day.length : 0;
    var nightMean = night.length ? night.reduce(function (a, b) { return a + b; }, 0) / night.length : 0;
    return Math.max(0.2, (dayMean - nightMean) * scale / 12 + 0.5);
  }

  function pumpSeconds(currentSoilPct, dryingPerHour) {
    if (currentSoilPct === null) return null;
    if (currentSoilPct >= SOIL_TARGET_HI) return 0;
    // hệ số quy đổi ~12s bơm để tăng 1% đất (xấp xỉ, trung thực); kẹp an toàn
    var needPct = SOIL_TARGET_LO - currentSoilPct; // tăng tới đáy mục tiêu
    var sec = Math.round(needPct * 12);
    return clamp(sec, 0, 600); // an toàn tối đa 10 phút; bơm firmware còn giới hạn 15s/30s
  }

  // ---------- ánh sáng hiện tại vs trung bình cùng giờ lịch sử ----------
  function luxRecommendation(samples, currentHour, currentLux) {
    var curve = curveFor(samples, ['light_lux_est', 'solar_radiation_wm2', 'avg_solar_radiation_wm2']);
    var slot = curve[currentHour]; var histLux = slot && slot.value !== null ? slot.value : null;
    // W/m2 → ~lux xấp xỉ (schema.sql ghi lux≈W/m2*120), nhưng chỉ so sánh tương đối
    if (histLux === null || currentLux === null) return { rec: false, hist: histLux };
    return { rec: currentLux < histLux * 0.6, hist: round(histLux, 0), current: round(currentLux, 0) };
  }

  // nhiệt độ đêm < 14°C cùng kỳ
  function coldNightRisk(samples) {
    var curve = curveFor(samples, ['temperature_c', 'avg_temp_c']);
    var night = curve.filter(function (c) { return c.hour < 6 || c.hour >= 18; }).map(function (c) { return c.value; }).filter(function (v) { return v !== null; });
    var minNight = night.length ? Math.min.apply(null, night) : null;
    return { risk: minNight !== null && minNight < COLD_NIGHT_C, minNight: round(minNight, 1) };
  }

  // ---------- dự báo kết hợp ----------
  function computeForecasts(cmp, live) {
    var samples = cmp.samples;
    var curHour = (new Date()).getHours();
    var baseSoilCurve = curveFor(samples, ['soil_moisture_m3m3', 'soil_moisture_pct', 'avg_soil_moisture_m3m3']);
    var soilScale = (function () { var v = baseSoilCurve.filter(function (c) { return c.value !== null; }).map(function (c) { return c.value; }); var m = v.length ? v.reduce(function (a, b) { return a + b; }, 0) / v.length : 0; return m < 1.5 ? 100 : 1; })();

    // độ ẩm đất %: dùng curve lịch sử *100 nếu m3/m3
    var soilCurve = baseSoilCurve.map(function (c) { return { hour: c.hour, value: c.value !== null ? round(c.value * soilScale, 1) : null }; });
    var luxCurve = curveFor(samples, ['light_lux_est', 'solar_radiation_wm2', 'avg_solar_radiation_wm2']);

    var soilNow = live.soilPct;
    if (soilNow === null && live.soilRaw != null) soilNow = null; // raw không quy đổi; dùng lịch sử
    var soilTrend = trendPerHour(soilCurve, curHour, soilNow);
    var luxTrend = trendPerHour(luxCurve, curHour, live.lux);

    function pack(curve, cur, trend, useHistOnly) {
      return [1, 3, 6].map(function (h) {
        return forecastAt(curve, curHour, useHistOnly ? null : cur, h, trend);
      });
    }
    return {
      soil: pack(soilCurve, soilNow, soilTrend, soilNow === null),
      lux: pack(luxCurve, live.lux, luxTrend, false),
      offsets: [1, 3, 6],
      currentHour: curHour
    };
  }

  // ---------- đề xuất vận hành ----------
  function buildRecommendations(cmp, live, fc) {
    var recs = [];
    var samples = cmp.samples;
    var soilNow = live.soilPct;
    var drying = soilHistoricalDryingPerHour(samples);

    // --- Tưới tiêu ---
    var pumpSec = pumpSeconds(soilNow, drying);
    if (soilNow === null) {
      recs.push({ kind: 'pump', title: 'Tưới tiêu', level: 'info', text: 'Chưa có độ ẩm đất thật (GPIO34). Không tính được giây bơm; hiệu chuẩn đất trước.', action: { pump: null } });
    } else if (soilNow < SOIL_TARGET_LO) {
      recs.push({
        kind: 'pump', title: 'Tưới tiêu', level: soilNow < 35 ? 'warn' : 'info',
        text: 'Đất ' + round(soilNow, 1) + '% < ' + SOIL_TARGET_LO + '%. Cùng kỳ Đà Lạt ' + (drying >= 0 ? 'khô ~' + round(drying, 1) + '%/h ban ngày' : '') + '. Bật bơm ~' + pumpSec + 's để về ' + SOIL_TARGET_LO + '–' + SOIL_TARGET_HI + '%.',
        pumpSec: pumpSec, action: { pump: true }
      });
    } else if (soilNow > SOIL_TARGET_HI) {
      recs.push({ kind: 'pump', title: 'Tưới tiêu', level: 'info', text: 'Đất ' + round(soilNow, 1) + '% trong khoảng ' + SOIL_TARGET_LO + '–' + SOIL_TARGET_HI + '%. Không cần tưới.', pumpSec: 0, action: { pump: false } });
    } else {
      recs.push({ kind: 'pump', title: 'Tưới tiêu', level: 'ok', text: 'Đất ' + round(soilNow, 1) + '% ổn (' + SOIL_TARGET_LO + '–' + SOIL_TARGET_HI + '%). Không bật bơm.', pumpSec: 0, action: { pump: false } });
    }

    // --- Quạt / thông gió (dựa trên độ ẩm đất đang có + ngưỡng tưới) ---
    if (soilNow === null) {
      recs.push({ kind: 'fan', title: 'Thông gió', level: 'info', text: 'Chưa có độ ẩm đất thật; không tự đề xuất bật quạt.', action: null });
    } else if (soilNow > SOIL_TARGET_HI) {
      recs.push({ kind: 'fan', title: 'Thông gió', level: 'info', text: 'Đất đủ ẩm; có thể bật quạt hỗ trợ thông gió.', action: { fan: true } });
    } else {
      recs.push({ kind: 'fan', title: 'Thông gió', level: 'ok', text: 'Độ ẩm đất chưa vượt ngưỡng; không cần bật thêm quạt.', action: { fan: false } });
    }

    // Chỉ có relay Bơm + Quạt; ánh sáng BH1750 được hiển thị nhưng không điều khiển đèn.

    // Không dùng nhiệt độ/độ ẩm không khí, mưa cảm biến, CO2 hoặc cảm biến khác không có trên ESP32.

    return recs;
  }

  // ---------- render ----------
  function fmtV(v, unit) { return v === null || v === undefined ? '—' : v + (unit || ''); }

  function render(containerId, target) {
    var el = typeof containerId === 'string' ? $(containerId) : containerId; if (!el) return null;
    var t = target || targetDate();
    var live = currentLive();
    var cmp = buildCompare(t);
    var fc = computeForecasts(cmp, live);
    var recs = buildRecommendations(cmp, live, fc);
    var mmdd = ('0' + t.getDate()).slice(-2) + '/' + ('0' + (t.getMonth() + 1)).slice(-2);
    var yearsTxt = cmp.years.length ? cmp.years.join(', ') : '—';

    var compareRows = cmp.perYear.length ? cmp.perYear.map(function (r) {
      return '<tr><td class="px-3 py-2 font-medium">' + r.year + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(r.rainAvg, ' mm') + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums text-slate-400">' + r.count + '</td></tr>';
    }).join('') : '<tr><td colspan="3" class="px-3 py-4 text-center text-slate-400">Không có mẫu cùng kỳ.</td></tr>';

    function fcCell(arr) { return arr.map(function (v) { return '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(v) + '</td>'; }).join(''); }

    var fcRows =
      '<tr><td class="px-3 py-2 font-medium">Độ ẩm đất (%)</td>' + fcCell(fc.soil) + '</tr>' +
      '<tr><td class="px-3 py-2 font-medium">Ánh sáng (lux)</td>' + fcCell(fc.lux) + '</tr>';

    var recHtml = recs.map(function (r) {
      var color = r.level === 'warn' ? 'border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200' :
        r.level === 'ok' ? 'border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200' :
        'border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/50';
      return '<div class="rounded-xl border p-3 ' + color + '"><p class="text-xs font-bold">' + esc(r.title) + (r.pumpSec ? ' · ~' + r.pumpSec + 's' : '') + '</p><p class="mt-1 text-[11px] leading-relaxed">' + esc(r.text) + '</p></div>';
    }).join('');

    el.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2 mb-3">' +
        '<div><h3 class="text-sm font-bold">Mô hình AI Dự đoán &amp; Đề xuất Giải pháp</h3>' +
        '<p class="text-[11px] text-slate-400">Dựa trên dữ liệu cùng kỳ các năm trước · 100% trình duyệt · Firebase ' + esc(DEVICE_ROOT) + '</p></div>' +
        '<span class="rounded-full px-2.5 py-0.5 text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">Client-side · không cần server</span></div>' +

        '<div class="rounded-xl border border-slate-200 dark:border-slate-800 p-3 mb-3">' +
        '<p class="text-xs font-bold mb-2">Đối chiếu lịch sử cùng ngày (' + mmdd + ') các năm trước</p>' +
        '<p class="text-[11px] text-slate-400 mb-2">Năm trong dataset: ' + esc(yearsTxt) + ' · ±' + ANALOG_DAYS + ' ngày · <b>' + cmp.totalSamples + '</b> mẫu cùng kỳ đã phân tích</p>' +
        '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr class="text-slate-400">' +
        '<th class="px-3 py-2 text-left">Năm</th><th class="px-3 py-2 text-right">Mưa TB</th><th class="px-3 py-2 text-right">Mẫu</th></tr></thead>' +
        '<tbody>' + compareRows + '</tbody></table></div>' +
        '<p class="mt-2 text-[11px] text-slate-400">Tổng hợp cùng kỳ: Mưa TB ' + fmtV(cmp.rainAvg, ' mm') + '.</p></div>' +

        '<div class="rounded-xl border border-slate-200 dark:border-slate-800 p-3 mb-3">' +
        '<p class="text-xs font-bold mb-2">Dự đoán (đường cong theo giờ lịch sử + giá trị thực tế Firebase)</p>' +
        '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr class="text-slate-400"><th class="px-3 py-2 text-left">Chỉ số</th><th class="px-3 py-2 text-right">+1 giờ</th><th class="px-3 py-2 text-right">+3 giờ</th><th class="px-3 py-2 text-right">+6 giờ</th></tr></thead>' +
        '<tbody>' + fcRows + '</tbody></table></div></div>' +

        '<div class="rounded-xl border border-slate-200 dark:border-slate-800 p-3 mb-3">' +
        '<p class="text-xs font-bold mb-2">Hướng giải quyết &amp; Kịch bản vận hành đề xuất</p><div class="space-y-2">' + recHtml + '</div></div>' +

        '<button id="sgAiApply" type="button" class="w-full rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white transition hover:bg-emerald-700">Áp dụng đề xuất AI</button>' +
        '<p id="sgAiApplyMsg" class="mt-2 text-center text-[11px] text-slate-400"></p>';

    var btn = $('sgAiApply');
    if (btn) btn.addEventListener('click', function () { applyAI(recs); });
    window.__SG_AI_LAST__ = { cmp: cmp, forecasts: fc, recs: recs, live: live, target: mmdd };
    return window.__SG_AI_LAST__;
  }

  // ---------- Áp dụng giải pháp AI ngay -> Firebase ----------
  async function applyAI(recs) {
    var msg = $('sgAiApplyMsg'); if (msg) msg.textContent = 'Đang đẩy lên Firebase…';
    var desired = {}; var pumpRec = null; var fanRec = null;
    (recs || []).forEach(function (r) {
      if (!r.action) return;
      if (r.action.pump === true) { desired.pump = true; pumpRec = r; }
      if (r.action.pump === false) desired.pump = false;
      if (r.action.fan === true) { desired.fan = true; fanRec = r; }
      if (r.action.fan === false) desired.fan = false;
    });
    // firmware `pull_firebase` chỉ áp dụng relay khi MANUAL; chuyển sang MANUAL + desired
    var base = FIREBASE_BASE + DEVICE_ROOT;
    var writes = {};
    writes[base + '/control/mode'] = 'MANUAL';
    writes[base + '/config/controlMode'] = 'MANUAL';
    writes[base + '/controlMode'] = 'MANUAL';
    Object.keys(desired).forEach(function (k) { writes[base + '/actuators/desired/' + k] = desired[k]; });
    // ghi nhận vào Chế độ / AI
    writes[base + '/status/aiReason/pump'] = 'AI đề xuất Bơm: ' + (pumpRec ? pumpRec.text : 'đề xuất vận hành');
    writes[base + '/status/aiReason/fan'] = 'AI đề xuất Quạt: ' + (fanRec ? fanRec.text : 'đề xuất vận hành');
    writes[base + '/status/aiRule'] = 'AI_ANALOG_FORECAST';
    writes[base + '/ai/lastSuggestion'] = { at: Date.now(), desired: desired, recs: (recs || []).map(function (r) { return r.title + ': ' + r.text; }) };

    try {
      // Firebase RTDB multi-path PATCH
      var res = await fetch(base + '.json', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(writes) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (msg) msg.textContent = 'Đã áp dụng: chuyển MANUAL + ' + (Object.keys(desired).join(', ') || 'chỉ ghi nhận') + '. ESP32 sẽ nhận trong ~5s.';
      // cập nhật nhãn Chế độ / AI trong trang analytics nếu có
      if ($('liveMode')) $('liveMode').textContent = 'MANUAL';
      if ($('liveAiState')) $('liveAiState').textContent = 'AI: AI_ANALOG_FORECAST';
    } catch (e) {
      if (msg) msg.textContent = 'Lỗi đẩy Firebase: ' + (e.message || e);
    }
  }

  /* ==========================================================================
   * Dự báo thời tiết 7 ngày — Open-Meteo (không API key), Đà Lạt
   * Cache localStorage riêng cho Đà Lạt; tự làm mới mỗi 30 phút.
   * ======================================================================== */
  var WEATHER_CACHE_KEY = 'sg.weather.dalat.openMeteo.7d.v1';
  var WEATHER_CACHE_TTL_MS = 30 * 60 * 1000;
  var WEATHER_REFRESH_MS = 30 * 60 * 1000;
  var WEATHER_LOCATION_LABEL = 'Đà Lạt, Lâm Đồng (11.94°N, 108.46°E)';
  var WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=11.9404&longitude=108.4583&daily=weathercode,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max&timezone=Asia%2FBangkok&forecast_days=7';

  function weatherNum(v) { var n = Number(v); return Number.isFinite(n) ? n : null; }
  function weatherMeta(code) {
    var c = Number(code);
    if (c === 0) return { icon: '☀️', label: 'Trời quang' };
    if (c === 1) return { icon: '🌤️', label: 'Ít mây' };
    if (c === 2) return { icon: '⛅', label: 'Mây rải rác' };
    if (c === 3) return { icon: '☁️', label: 'Trời âm u' };
    if (c === 45 || c === 48) return { icon: '🌫️', label: 'Sương mù / độ ẩm cao' };
    if (c >= 51 && c <= 57) return { icon: '🌦️', label: 'Mưa phùn' };
    if (c >= 61 && c <= 67) return { icon: '🌧️', label: 'Mưa' };
    if (c >= 71 && c <= 77) return { icon: '❄️', label: 'Tuyết / băng' };
    if (c >= 80 && c <= 82) return { icon: '🌦️', label: 'Mưa rào' };
    if (c === 85 || c === 86) return { icon: '🌨️', label: 'Mưa tuyết' };
    if (c >= 95) return { icon: '⛈️', label: 'Dông / mưa giông' };
    return { icon: '🌡️', label: 'Thời tiết' };
  }

  function weatherDayLabel(dateStr, index) {
    var d = new Date(String(dateStr || '') + 'T00:00:00');
    if (isNaN(d.getTime())) return 'Ngày ' + (index + 1);
    var weekday = d.toLocaleDateString('vi-VN', { weekday: 'long' });
    var date = d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
    if (index === 0) return 'Hôm nay · ' + date;
    return weekday.charAt(0).toUpperCase() + weekday.slice(1) + ' · ' + date;
  }

  function parseWeatherForecast(json) {
    var daily = json && json.daily ? json.daily : {};
    var times = Array.isArray(daily.time) ? daily.time : [];
    var out = [];
    for (var i = 0; i < Math.min(7, times.length); i++) {
      var tempMin = weatherNum(daily.temperature_2m_min && daily.temperature_2m_min[i]);
      var tempMax = weatherNum(daily.temperature_2m_max && daily.temperature_2m_max[i]);
      var probability = weatherNum(daily.precipitation_probability_max && daily.precipitation_probability_max[i]);
      var precipitation = weatherNum(daily.precipitation_sum && daily.precipitation_sum[i]);
      var weathercode = weatherNum(daily.weathercode && daily.weathercode[i]);
      if (weathercode === null && Array.isArray(daily.weather_code)) weathercode = weatherNum(daily.weather_code[i]);
      out.push({
        date: times[i],
        weathercode: weathercode === null ? -1 : weathercode,
        tempMin: tempMin,
        tempMax: tempMax,
        precipitationProbabilityMax: probability === null ? 0 : clamp(probability, 0, 100),
        precipitationSum: precipitation === null ? 0 : Math.max(0, precipitation)
      });
    }
    return out;
  }

  function readWeatherCache() {
    try {
      var cached = JSON.parse(localStorage.getItem(WEATHER_CACHE_KEY) || 'null');
      if (!cached || !Array.isArray(cached.days) || !cached.days.length) return null;
      if (Number(cached.savedAt || 0) + WEATHER_CACHE_TTL_MS < Date.now()) return null;
      return cached;
    } catch (_) { return null; }
  }

  function readWeatherCacheStale() {
    try {
      var cached = JSON.parse(localStorage.getItem(WEATHER_CACHE_KEY) || 'null');
      return cached && Array.isArray(cached.days) && cached.days.length ? cached : null;
    } catch (_) { return null; }
  }

  function saveWeatherCache(days) {
    var packed = { savedAt: Date.now(), location: WEATHER_LOCATION_LABEL, days: days };
    try { localStorage.setItem(WEATHER_CACHE_KEY, JSON.stringify(packed)); } catch (_) {}
    return packed;
  }

  async function fetchWeatherForecast(force) {
    if (!force) {
      var cached = readWeatherCache();
      if (cached) return cached;
    }
    var response = await fetch(WEATHER_URL, { cache: 'no-store' });
    if (!response.ok) throw new Error('Open-Meteo HTTP ' + response.status);
    var json = await response.json();
    var days = parseWeatherForecast(json);
    if (!days.length) throw new Error('Open-Meteo không trả dữ liệu daily.');
    return saveWeatherCache(days);
  }

  function buildWeatherRecommendations(days, live) {
    days = Array.isArray(days) ? days.slice(0, 7) : [];
    live = live || currentLive();
    var recs = [];
    if (!days.length) return recs;

    var near = days.slice(0, 3);
    var soilPct = weatherNum(live.soilPct);
    var lux = weatherNum(live.lux);
    var rainDay = near.filter(function (d) {
      return (d.precipitationProbabilityMax || 0) >= 45 || (d.precipitationSum || 0) >= 1;
    }).sort(function (a, b) { return (b.precipitationProbabilityMax || 0) - (a.precipitationProbabilityMax || 0); })[0];
    var rainSoon = Boolean(rainDay);
    var rainStrong = near.some(function (d) { return (d.precipitationProbabilityMax || 0) >= 60 && (d.precipitationSum || 0) >= 3; });
    var fogDay = near.filter(function (d) { return d.weathercode === 45 || d.weathercode === 48; })[0];
    var hotDay = days.filter(function (d) { return d.tempMax !== null && d.tempMax >= 31; }).sort(function (a, b) { return b.tempMax - a.tempMax; })[0];
    var coolNightDay = days.filter(function (d) { return d.tempMin !== null && d.tempMin >= 13 && d.tempMin <= 16; })[0];
    var rainDayLabel = rainDay ? weatherDayLabel(rainDay.date, days.indexOf(rainDay)) : '';

    // 1) Rain: protect plants from over-irrigation; reduce watering.
    if (rainSoon) {
      recs.push({
        kind: 'weather-rain', title: 'Giảm tưới khi sắp mưa', level: rainStrong ? 'warn' : 'info',
        text: rainDayLabel + ': xác suất mưa ' + Math.round(rainDay.precipitationProbabilityMax || 0) + '%, lượng mưa ' + round(rainDay.precipitationSum || 0, 1) + ' mm. ' +
          (soilPct !== null ? 'Độ ẩm đất hiện tại ' + round(soilPct, 1) + '%; ' : 'Kiểm tra độ ẩm đất; ') +
          'kiểm tra độ ẩm trước khi tưới, bỏ tưới nếu mưa đủ, giảm lượng nước nếu vẫn cần và tránh úng rễ. Nhớ mưa chiều và sương mù ẩm.',
        action: { pump: false }
      });
    } else if (soilPct !== null && soilPct < 40) {
      recs.push({
        kind: 'weather-soil', title: 'Đất khô + không sắp mưa', level: 'warn',
        text: 'Độ ẩm đất GPIO34 hiện ' + round(soilPct, 1) + '% < 40%. Không có mưa đáng kể 3 ngày tới; kiểm tra Pump và tưới nhẹ nếu không có điều kiện khác cản trở.',
        action: { pump: true }
      });
    } else if (soilPct !== null && soilPct > 65) {
      recs.push({ kind: 'weather-soil', title: 'Đất đủ ẩm', level: 'ok', text: 'Độ ẩm đất hiện ' + round(soilPct, 1) + '%; không cần thêm Bơm.', action: { pump: false } });
    }

    // 2) Cool nights 13–16°C + humidity: reduce dew/mold + ventilation timing.
    if (coolNightDay) {
      recs.push({
        kind: 'weather-night', title: 'Đêm mát 13–16°C: phòng sương & nấm mốc', level: 'info',
        text: weatherDayLabel(coolNightDay.date, days.indexOf(coolNightDay)) + ': nhiệt thấp ~' + round(coolNightDay.tempMin, 1) + '°C. ' +
          'Ban đêm hạn chế quạt thông gió khi sương dày, đóng kín hạn chế thốt nước, tránh tưới lá; buổi sáng khi thấm khô có thể mở Quạt. ' +
          (fogDay ? 'Có sương mù / độ ẩm cao; ưu tiên thông thoáng và không để ướt nấm mốc.' : 'Theo dõi độ ẩm và khoảng thông gió.') + ' Hạn chế tưới chiều nếu mưa sắp đến.',
        action: null
      });
    }

    // 3) Fog / wet weather: ventilation strategy, protect leaves + soil.
    if (fogDay) {
      recs.push({
        kind: 'weather-fog', title: 'Sương mù ẩm cao', level: 'info',
        text: weatherDayLabel(fogDay.date, days.indexOf(fogDay)) + ': sương mù. Ban ngày có thể mở Quạt khi không khí đã khô để khỏi nấm; ban đêm hạn chế khi sương, kiểm tra lá ướt, không tưới ướt lá. ' +
          (soilPct !== null ? 'Độ ẩm đất GPIO34 hiện ' + round(soilPct, 1) + '%; ' : '') + 'chỉ tưới khi đất cần và không sắp mưa.',
        action: null
      });
    }

    // 4) Hot afternoons: cooling + evaporation + watering scheduling.
    if (hotDay) {
      recs.push({
        kind: 'weather-heat', title: 'Hạ nhiệt buổi trưa', level: 'info',
        text: weatherDayLabel(hotDay.date, days.indexOf(hotDay)) + ': cao ~' + round(hotDay.tempMax, 1) + '°C. ' +
          'Buổi trưa nóng, mở Quạt thông gió khi không khí nóng hơn nhà kính hoặc dùng che nắng/điều khiển thông gió khác; tưới nhẹ sớm sáng nếu đất khô và không mưa, tránh Bơm giữa trưa. ' +
          (lux !== null ? 'Ánh sáng BH1750 hiện ' + round(lux, 0) + ' lux; không suy kết luận nhiệt chỉ từ lux.' : 'Ánh sáng BH1750 hiện chưa có; không suy kết luận chỉ từ thời tiết.'),
        action: { fan: true }
      });
    }

    // Explicit guard: current sensors are only soil + BH1750; actuators are Pump + Fan.
    if (!recs.length) {
      recs.push({ kind: 'weather', title: 'Theo dõi thời tiết 7 ngày', level: 'ok', text: 'Không có dấu hiệu mưa/sương/mưa chiều/mưa buổi chiều, sương mù, 13–16°C ban đêm hoặc nóng buổi trưa. Dùng Độ ẩm đất GPIO34 + Ánh sáng BH1750 để quyết định Bơm/Quạt.', action: null });
    }
    return recs;
  }

  function ensureWeatherCss() {
    if (document.getElementById('sgWeatherCss')) return;
    var style = document.createElement('style'); style.id = 'sgWeatherCss';
    style.textContent = [
      '.sg-weather-card{background:#1e1b24!important;color:#f8fafc!important;border:1px solid #fb7185;border-radius:1rem;padding:1.25rem;margin:1rem 0;box-shadow:0 1px 3px rgba(0,0,0,.35)}',
      '.sg-weather-card h3,.sg-weather-card h4,.sg-weather-card p,.sg-weather-card span,.sg-weather-card b,.sg-weather-card strong{color:#f8fafc!important}',
      '.sg-weather-card .weather-muted{color:#cbd5e1!important}',
      '.sg-weather-location{color:#f8fafc!important;font-weight:700;margin:.25rem 0}',
      '.sg-weather-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:.75rem;margin-top:1rem}',
      '.sg-weather-day{background:#1e1b24!important;color:#f8fafc!important;border:1px solid rgba(248,250,252,.18);border-radius:.75rem;padding:.8rem;min-width:0}',
      '.sg-weather-day .weather-day-name{font-size:.7rem;line-height:1.25;color:#cbd5e1!important;margin-bottom:.4rem;overflow-wrap:anywhere}',
      '.sg-weather-day .weather-icon{font-size:1.5rem;margin:.1rem 0}',
      '.sg-weather-day .weather-label{font-size:.72rem;color:#cbd5e1!important;margin:.15rem 0 .45rem}',
      '.sg-weather-day .weather-temps{font-size:.92rem;font-weight:700;color:#f8fafc!important;margin:.3rem 0}',
      '.sg-weather-day .weather-metrics{font-size:.72rem;line-height:1.45;color:#cbd5e1!important}',
      '.sg-weather-day .weather-metrics b{color:#f8fafc!important}',
      '.sg-weather-recs{margin-top:1rem;display:grid;gap:.65rem}',
      '.sg-weather-rec{background:#1e1b24!important;color:#f8fafc!important;border:1px solid rgba(251,113,133,.45);border-left:4px solid #fb7185;border-radius:.75rem;padding:.8rem}',
      '.sg-weather-rec p{margin:.3rem 0 0;color:#f8fafc!important;font-size:.75rem;line-height:1.5}',
      '.sg-weather-rec .weather-muted{color:#cbd5e1!important}',
      '.sg-weather-card button{background:#fb7185!important;color:#1e1b24!important;border-radius:.5rem;padding:.65rem;font-weight:700;width:100%;margin-top:1rem}',
      '.sg-weather-card button:hover{filter:brightness(1.08)}',
      '.sg-weather-error{color:#fecdd3!important}'
    ].join('\\n');
    document.head.appendChild(style);
  }

  async function renderWeatherForecast(target, recsTarget, force) {
    var el = typeof target === 'string' ? $(target) : target; if (!el) return null;
    var recsEl = null;
    if (recsTarget) recsEl = typeof recsTarget === 'string' ? $(recsTarget) : recsTarget;
    ensureWeatherCss();
    el.className = 'sg-weather-card';
    el.innerHTML = '<h3>Dự báo thời tiết 7 ngày tới — Đà Lạt</h3><p class="sg-weather-location">' + esc(WEATHER_LOCATION_LABEL) + '</p><p class="weather-muted">Đang tải Open-Meteo...</p>';
    try {
      var packed = await fetchWeatherForecast(force);
      var days = packed.days.slice(0, 7);
      var recs = buildWeatherRecommendations(days, currentLive());
      var dayHtml = days.map(function (d, i) {
        var meta = weatherMeta(d.weathercode);
        return '<article class="sg-weather-day">' +
          '<div class="weather-day-name">' + esc(weatherDayLabel(d.date, i)) + '</div>' +
          '<div class="weather-icon" aria-hidden="true">' + meta.icon + '</div>' +
          '<div class="weather-label">' + esc(meta.label) + '</div>' +
          '<div class="weather-temps">Thấp ' + fmtV(d.tempMin === null ? null : round(d.tempMin, 1), '°C') + ' · Cao ' + fmtV(d.tempMax === null ? null : round(d.tempMax, 1), '°C') + '</div>' +
          '<div class="weather-metrics">☔ Xác suất mưa <b>' + Math.round(d.precipitationProbabilityMax || 0) + '%</b><br/>Lượng mưa <b>' + round(d.precipitationSum || 0, 1) + ' mm</b></div>' +
          '</article>';
      }).join('');
      var recHtml = recs.map(function (r) {
        return '<div class="sg-weather-rec"><strong>' + esc(r.title) + '</strong><p>' + esc(r.text) + '</p></div>';
      }).join('');
      var savedAt = packed.savedAt ? new Date(Number(packed.savedAt)).toLocaleString('vi-VN') : '';
      el.innerHTML =
        '<h3>Dự báo thời tiết 7 ngày tới — Đà Lạt</h3>' +
        '<p class="sg-weather-location">' + esc(WEATHER_LOCATION_LABEL) + '</p>' +
        '<p class="weather-muted">Open-Meteo · no key · cache localStorage 30 phút' + (savedAt ? ' · cập nhật ' + esc(savedAt) : '') + '</p>' +
        '<div class="sg-weather-grid">' + dayHtml + '</div>' +
        '<div class="sg-weather-recs">' + recHtml + '</div>' +
        '<button id="sgWeatherRefresh" type="button">Làm mới dự báo</button>';
      var refresh = document.getElementById('sgWeatherRefresh'); if (refresh) refresh.addEventListener('click', function () { renderWeatherForecast(el, recsEl, true); });
      var recTargetEl = recsEl;
      if (recTargetEl) recTargetEl.innerHTML = recHtml; // optional separate rec frame
      window.__SG_WEATHER__ = { days: days, recommendations: recs, location: WEATHER_LOCATION_LABEL, cacheKey: WEATHER_CACHE_KEY, savedAt: packed.savedAt };
      return window.__SG_WEATHER__;
    } catch (e) {
      var stale = readWeatherCacheStale();
      if (stale && stale.days) {
        // Render stale cache when network unavailable rather than block AI.
        try {
          var staleDays = stale.days.slice(0, 7);
          // Re-render from stale in a simple compact form.
          el.innerHTML = '<h3>Dự báo thời tiết 7 ngày tới — Đà Lạt</h3><p class="sg-weather-location">' + esc(WEATHER_LOCATION_LABEL) + '</p><p class="weather-muted">Không tải được mạng; hiện cache cũ.</p><div class="sg-weather-grid">' + staleDays.map(function (d, i) { return '<article class="sg-weather-day"><div class="weather-day-name">' + esc(weatherDayLabel(d.date, i)) + '</div><div class="weather-temps">Thấp ' + fmtV(d.tempMin, '°C') + ' · Cao ' + fmtV(d.tempMax, '°C') + '</div><div class="weather-metrics">Mưa ' + Math.round(d.precipitationProbabilityMax || 0) + '% · ' + round(d.precipitationSum || 0, 1) + ' mm</div></article>'; }).join('') + '</div>';
        } catch (_) {}
      } else {
        el.innerHTML = '<h3>Dự báo thời tiết 7 ngày tới — Đà Lạt</h3><p class="sg-weather-location">' + esc(WEATHER_LOCATION_LABEL) + '</p><p class="sg-weather-error">Không tải được Open-Meteo: ' + esc(e.message || e) + '. Không chặn AI hiện tại; kiểm tra mạng rồi làm mới.</p>';
      }
      return null;
    }
  }

  window.SGAIPredict = {
    render: render,
    renderWeatherForecast: renderWeatherForecast,
    fetchWeatherForecast: fetchWeatherForecast,
    buildWeatherRecommendations: buildWeatherRecommendations,
    weatherRecommendations: buildWeatherRecommendations,
    buildCompare: buildCompare,
    computeForecasts: computeForecasts,
    buildRecommendations: buildRecommendations,
    applyAI: applyAI
  };
})();
