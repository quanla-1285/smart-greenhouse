/* firebase_realtime.js — Realtime Firebase RTDB listener + live history (no ThingSpeak delay). */
import { initializeApp, getApp, deleteApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getDatabase, ref, onValue } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

const DEVICE_ID = 'GH-NODE-01';
const DEVICE_ROOT = `greenhouse/devices/${DEVICE_ID}`;
const FIREBASE_DATABASE_URL = 'https://smart-greenhouse-8c1c8-default-rtdb.asia-southeast1.firebasedatabase.app';
const MAX_POINTS = 50;
const LS_KEY = 'sg.liveSeries';

function loadSeries() { try { const v = JSON.parse(localStorage.getItem(LS_KEY) || '[]'); return Array.isArray(v) ? v.slice(-MAX_POINTS) : []; } catch (_) { return []; } }
function saveSeries(s) { try { localStorage.setItem(LS_KEY, JSON.stringify(s.slice(-MAX_POINTS))); } catch (_) {} }

export const liveSeries = loadSeries();

export function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

export function extractPoint(telemetry) {
  const air = telemetry.air || {}; const soil = telemetry.soil || {}; const light = telemetry.light || {}; const quality = telemetry.quality || {};
  return {
    ts: num(telemetry.ts) || Date.now(),
    temperature: num(air.tempC ?? telemetry.temperature ?? telemetry.temp),
    humidity: num(air.humPct ?? telemetry.humidity ?? telemetry.hum),
    soilPct: num(soil.moisturePct ?? telemetry.soilPct ?? telemetry.soil),
    lux: num(light.lux ?? telemetry.lux ?? telemetry.lightLux),
    faultMask: num(quality.faultMask ?? telemetry.faultMask) || 0
  };
}

export function pushPoint(telemetry) {
  const p = extractPoint(telemetry || {});
  liveSeries.push(p); while (liveSeries.length > MAX_POINTS) liveSeries.shift(); saveSeries(liveSeries);
  return p;
}

export async function attachFirebaseRealtime(onLive, onHistory) {
  // no separate apiKey needed for public RTDB read; databaseURL + projectId for SDK
  const appName = 'sg_realtime';
  try { const app = getApp(appName); await deleteApp(app); } catch (_) {}
  const projectId = FIREBASE_DATABASE_URL.split('.')[0].split('//')[1].split('-default-rtdb')[0];
  const app = initializeApp({ projectId, databaseURL: FIREBASE_DATABASE_URL }, appName);
  const db = getDatabase(app);

  const unsubs = [];
  unsubs.push(onValue(ref(db, DEVICE_ROOT), (snap) => {
    const val = snap.val() || {};
    if (val.telemetry?.current) pushPoint(val.telemetry.current);
    if (onLive) onLive(val);
  }));
  // merge branch /history if present
  unsubs.push(onValue(ref(db, `${DEVICE_ROOT}/history`), (snap) => {
    const val = snap.val() || null;
    if (onHistory) onHistory(val);
  }));
  return async () => { unsubs.forEach((u) => { try { u(); } catch (_) {} }); try { await deleteApp(app); } catch (_) {} };
}
