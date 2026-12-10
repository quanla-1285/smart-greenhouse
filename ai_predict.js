/* =============================================================================
 * ai_predict.js — Mô hình AI Dự đoán & Đề xuất Giải pháp (100% client-side)
 * Historical Analog Forecasting cho Smart Greenhouse Đà Lạt.
 *   - So khớp cùng ngày/tháng ±3 ngày qua mọi năm trong data/dalat_dataset.json.
 *   - Bảng đối chiếu lịch sử cùng ngày + dự báo +1h/+3h/+6h (độ ẩm đất, nhiệt độ,
 *     độ ẩm không khí, ánh sáng lux) kết hợp giá trị live Firebase GH-NODE-01.
 *   - Xử lý DHT11 lỗi/chưa trả dữ liệu (cần tempC>0 & humPct>0 / không faultMask&1): dùng dữ liệu nền cùng kỳ Đà Lạt.
 *   - Đề xuất vận hành (tưới bơm giây, sương đêm, ánh sáng quang hợp) + nút
 *     "Áp dụng giải pháp AI ngay" đẩy actuators.desired + chế độ/AI lên Firebase.
 * Không cần server Python/MySQL. Tương thích GitHub Pages + Dark Mode hiện có.
 * =========================================================================== */
(function () {
  'use strict';

  var FIREBASE_BASE = 'https://smart-greenhouse-8c1c8-default-rtdb.asia-southeast1.firebasedatabase.app';
  var DEVICE_ROOT = '/greenhouse/devices/GH-NODE-01';
  var SOIL_TARGET_LO = 55, SOIL_TARGET_HI = 65;     // % mục tiêu tưới
  var COLD_NIGHT_C = 14;                            // ngưỡng sương đêm °C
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
  function faultMask() {
    var st = S(); var live = st.liveTelemetry || st.telemetry || {};
    var fm = num(st.faultMask);
    if (fm === null) fm = num((live.quality || {}).faultMask);
    return fm || 0;
  }
  function currentLive() {
    var st = S(); var t = st.liveTelemetry || st.telemetry || st.live || {};
    var soil = t.soil || {}; var air = t.air || {}; var light = t.light || {};
    return {
      soilPct: num(soil.moisturePct != null ? soil.moisturePct : st.soil),
      soilRaw: num(soil.rawAdc != null ? soil.rawAdc : st.soilRaw),
      tempC: num(air.tempC != null ? air.tempC : st.temp),
      humPct: num(air.humPct != null ? air.humPct : st.hum),
      pressureHpa: num(air.pressureHpa != null ? air.pressureHpa : st.pressure),
      lux: num(light.lux != null ? light.lux : st.lux),
      ts: num(t.ts || st.lastSeen)
    };
  }

  // DHT11 hợp lệ khi tempC > 0 && humPct > 0 && !(faultMask&1); không thì dùng nền cùng kỳ
  function dhtFaulty() {
    var c = currentLive();
    if ((faultMask() & 1) !== 0) return true;
    return !(c.tempC !== null && c.tempC > 0 && c.humPct !== null && c.humPct > 0);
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
    var tempCurve = curveFor(samples, ['temperature_c', 'avg_temp_c']);
    var humCurve = curveFor(samples, ['humidity_pct', 'avg_humidity_pct']);
    var luxCurve = curveFor(samples, ['light_lux_est', 'solar_radiation_wm2', 'avg_solar_radiation_wm2']);

    var soilNow = live.soilPct;
    if (soilNow === null && live.soilRaw != null) soilNow = null; // raw không quy đổi; dùng lịch sử
    // DHT11 lỗi -> nhiệt/ẩm dùng nền lịch sử
    var tempNow = live.tempC, humNow = live.humPct, dhtBad = dhtFaulty();
    var soilTrend = trendPerHour(soilCurve, curHour, soilNow);
    var tempTrend = trendPerHour(tempCurve, curHour, dhtBad ? null : tempNow);
    var humTrend = trendPerHour(humCurve, curHour, dhtBad ? null : humNow);
    var luxTrend = trendPerHour(luxCurve, curHour, live.lux);

    function pack(curve, cur, trend, useHistOnly) {
      return [1, 3, 6].map(function (h) {
        return forecastAt(curve, curHour, useHistOnly ? null : cur, h, trend);
      });
    }
    return {
      soil: pack(soilCurve, soilNow, soilTrend, soilNow === null),
      temp: pack(tempCurve, tempNow, tempTrend, dhtBad),
      hum: pack(humCurve, humNow, humTrend, dhtBad),
      lux: pack(luxCurve, live.lux, luxTrend, false),
      offsets: [1, 3, 6],
      currentHour: curHour
    };
  }

  // ---------- đề xuất vận hành ----------
  function buildRecommendations(cmp, live, fc) {
    var recs = [];
    var samples = cmp.samples;
    var curHour = (new Date()).getHours();
    var dhtBad = dhtFaulty();
    var soilNow = live.soilPct;
    var drying = soilHistoricalDryingPerHour(samples);
    var tempForLogic = dhtBad ? (cmp.tempAvg != null ? cmp.tempAvg : null) : live.tempC;
    var nightRisk = coldNightRisk(samples);
    var lux = luxRecommendation(samples, curHour, live.lux);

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

    // --- Nhiệt độ & Sương đêm ---
    if (nightRisk.risk) {
      recs.push({
        kind: 'fan', title: 'Nhiệt độ & Sương đêm', level: 'warn',
        text: 'Cùng kỳ Đà Lạt ngày này đêm xuống ~' + nightRisk.minNight + '°C (<' + COLD_NIGHT_C + '°C). Sau 18h đóng kín màn che/giảm quạt thông gió tránh sốc nhiệt + sương.',
        action: { fan: false }
      });
    } else {
      recs.push({ kind: 'fan', title: 'Nhiệt độ & Sương đêm', level: 'ok', text: 'Đêm cùng kỳ không dưới ' + COLD_NIGHT_C + '°C; vận hành quạt bình thường.', action: null });
    }

    // --- Ánh sáng quang hợp ---
    if (lux.rec) {
      recs.push({ kind: 'grow', title: 'Ánh sáng quang hợp', level: 'warn', text: 'Sáng hiện tại ' + lux.current + ' lux < TB cùng giờ lịch sử ~' + lux.hist + '. Bật đèn bổ sung.', action: { grow: true } });
    } else {
      recs.push({ kind: 'grow', title: 'Ánh sáng quang hợp', level: 'ok', text: 'Ánh sáng đủ so với cùng giờ lịch sử; không cần đèn.', action: { grow: false } });
    }

    // đặc thù khí hậu cùng kỳ
    if (cmp.rainAvg !== null && cmp.rainAvg < 1.5) recs.push({ kind: 'climate', title: 'Khí hậu cùng kỳ', level: 'info', text: 'Đầu tháng 12 Đà Lạt ít mưa (mưa TB cùng kỳ ~' + cmp.rainAvg + ' mm). Chú ý khô hạn.', action: null });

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
    var dhtBad = dhtFaulty();
    var mmdd = ('0' + t.getDate()).slice(-2) + '/' + ('0' + (t.getMonth() + 1)).slice(-2);
    var yearsTxt = cmp.years.length ? cmp.years.join(', ') : '—';

    var compareRows = cmp.perYear.length ? cmp.perYear.map(function (r) {
      return '<tr><td class="px-3 py-2 font-medium">' + r.year + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(r.tempAvg, '°C') + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(r.tempMin, '') + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(r.tempMax, '') + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(r.humAvg, '%') + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(r.rainAvg, ' mm') + '</td>' +
        '<td class="px-3 py-2 text-right tabular-nums text-slate-400">' + r.count + '</td></tr>';
    }).join('') : '<tr><td colspan="7" class="px-3 py-4 text-center text-slate-400">Không có mẫu cùng kỳ.</td></tr>';

    function fcCell(arr) { return arr.map(function (v) { return '<td class="px-3 py-2 text-right tabular-nums">' + fmtV(v) + '</td>'; }).join(''); }

    var fcRows =
      '<tr><td class="px-3 py-2 font-medium">Độ ẩm đất (%)</td>' + fcCell(fc.soil) + '</tr>' +
      '<tr><td class="px-3 py-2 font-medium">Nhiệt độ (°C)' + (dhtBad ? ' <span class="text-[10px] text-amber-500">nền cùng kỳ</span>' : '') + '</td>' + fcCell(fc.temp) + '</tr>' +
      '<tr><td class="px-3 py-2 font-medium">Độ ẩm không khí (%)' + (dhtBad ? ' <span class="text-[10px] text-amber-500">nền cùng kỳ</span>' : '') + '</td>' + fcCell(fc.hum) + '</tr>' +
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
        '<th class="px-3 py-2 text-left">Năm</th><th class="px-3 py-2 text-right">Nhiệt TB</th><th class="px-3 py-2 text-right">Min</th><th class="px-3 py-2 text-right">Max</th><th class="px-3 py-2 text-right">Ẩm TB</th><th class="px-3 py-2 text-right">Mưa TB</th><th class="px-3 py-2 text-right">Mẫu</th></tr></thead>' +
        '<tbody>' + compareRows + '</tbody></table></div>' +
        '<p class="mt-2 text-[11px] text-slate-400">Tổng hợp cùng kỳ: Nhiệt TB ' + fmtV(cmp.tempAvg, '°C') + ' (' + fmtV(cmp.tempMin, '') + '→' + fmtV(cmp.tempMax, '') + '), Ẩm TB ' + fmtV(cmp.humAvg, '%') + ', Mưa TB ' + fmtV(cmp.rainAvg, ' mm') + '.</p></div>' +

        '<div class="rounded-xl border border-slate-200 dark:border-slate-800 p-3 mb-3">' +
        '<p class="text-xs font-bold mb-2">Dự đoán (đường cong theo giờ lịch sử + giá trị thực tế Firebase)</p>' +
        '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr class="text-slate-400"><th class="px-3 py-2 text-left">Chỉ số</th><th class="px-3 py-2 text-right">+1 giờ</th><th class="px-3 py-2 text-right">+3 giờ</th><th class="px-3 py-2 text-right">+6 giờ</th></tr></thead>' +
        '<tbody>' + fcRows + '</tbody></table></div>' +
        (dhtBad ? '<p class="mt-2 text-[11px] text-amber-600 dark:text-amber-400">Dữ liệu nền cùng kỳ Đà Lạt: DHT11 chưa trả dữ liệu thật (cần tempC &gt; 0 &amp; humPct &gt; 0 / không faultMask&amp;1). Nhiệt độ/độ ẩm dùng nền lịch sử.</p>' : '') + '</div>' +

        '<div class="rounded-xl border border-slate-200 dark:border-slate-800 p-3 mb-3">' +
        '<p class="text-xs font-bold mb-2">Hướng giải quyết &amp; Kịch bản vận hành đề xuất</p><div class="space-y-2">' + recHtml + '</div></div>' +

        '<button id="sgAiApply" type="button" class="w-full rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white transition hover:bg-emerald-700">Áp dụng giải pháp AI ngay</button>' +
        '<p id="sgAiApplyMsg" class="mt-2 text-center text-[11px] text-slate-400"></p>';

    var btn = $('sgAiApply');
    if (btn) btn.addEventListener('click', function () { applyAI(recs); });
    window.__SG_AI_LAST__ = { cmp: cmp, forecasts: fc, recs: recs, live: live, target: mmdd };
    return window.__SG_AI_LAST__;
  }

  // ---------- Áp dụng giải pháp AI ngay -> Firebase ----------
  async function applyAI(recs) {
    var msg = $('sgAiApplyMsg'); if (msg) msg.textContent = 'Đang đẩy lên Firebase…';
    var desired = {}; var pumpRec = null;
    (recs || []).forEach(function (r) {
      if (!r.action) return;
      if (r.action.pump === true) { desired.pump = true; pumpRec = r; }
      if (r.action.pump === false) desired.pump = false;
      if (r.action.fan === true) desired.fan = true; if (r.action.fan === false) desired.fan = false;
      if (r.action.grow === true) desired.growLight = true; if (r.action.grow === false) desired.growLight = false;
    });
    // firmware `pull_firebase` chỉ áp dụng relay khi MANUAL; chuyển sang MANUAL + desired
    var base = FIREBASE_BASE + DEVICE_ROOT;
    var writes = {};
    writes[base + '/control/mode'] = 'MANUAL';
    writes[base + '/config/controlMode'] = 'MANUAL';
    writes[base + '/controlMode'] = 'MANUAL';
    Object.keys(desired).forEach(function (k) { writes[base + '/actuators/desired/' + k] = desired[k]; });
    // ghi nhận vào Chế độ / AI
    writes[base + '/status/aiReason/pump'] = 'AI cùng kỳ: ' + (pumpRec ? pumpRec.text : 'đề xuất vận hành');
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

  window.SGAIPredict = { render: render, buildCompare: buildCompare, computeForecasts: computeForecasts, buildRecommendations: buildRecommendations, applyAI: applyAI };
})();
