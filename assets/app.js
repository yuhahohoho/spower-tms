/* 에스파워 TMS 가동 현황 — data/forecast.json 을 주기적으로 다시 읽어 화면을 그린다 */
'use strict';

const DATA_URL = './data/forecast.json';
const REFRESH_MS = 3 * 60 * 1000;   // 화면 자동 갱신 주기
const STALE_MIN = 180;              // 공개 시차(보통 1~2시간)를 감안한 수집 지연 경고 기준
const STORE_KEY = 'spower_actual_receipts';

// 당사 수열량은 공개하지 않는다: PC에서 실행할 때만 채워지고, 공개 홈페이지에서는 항상 null
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
let privateReceipts = null;

let data = null;
let trendHours = 24;
let chartMetric = 'gcal';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => Number(n).toLocaleString('ko-KR');
const pad2 = n => String(n).padStart(2, '0');
// 데이터의 시각은 모두 한국시간
const parseKst = s => new Date(s.replace(' ', 'T') + ':00+09:00');
const shortDt = s => `${s.slice(5, 7)}/${s.slice(8, 10)} ${s.slice(11, 16)}`;

function duration(min) {
  if (min < 60) return `${Math.max(0, Math.round(min))}분`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h}시간${min % 60 >= 1 ? ` ${Math.round(min % 60)}분` : ''}` : `${Math.floor(h / 24)}일 ${h % 24}시간`;
}

/* ---------------------------------------------------------------- 실시간 현황 */
const STATUS = {
  '가동': { cls: 'st-run', icon: '●' },
  '정지': { cls: 'st-stop', icon: '■' },
  '확인불가': { cls: 'st-unk', icon: '▲' },
  '미수집': { cls: 'st-unk', icon: '▲' },
};

function card(cls, title, value, sub) {
  return `<div class="kpi ${cls}"><div class="k-label">${title}</div><div class="k-val">${value}</div><div class="k-sub">${sub}</div></div>`;
}

function renderLive() {
  const { live, meta, history } = data;
  const ageMin = live.measured_at ? (Date.now() - parseKst(live.measured_at)) / 60000 : Infinity;
  const stale = ageMin > STALE_MIN;

  const pill = $('pillLive');
  pill.className = 'pill ' + (stale ? 'pill-warn' : 'pill-actual');
  pill.textContent = live.measured_at
    ? `${stale ? '▲ 수집 지연' : '● 자동 수집 중'} · 최근 측정 ${shortDt(live.measured_at)} (${duration(ageMin)} 전)`
    : '▲ 수집된 자료 없음';

  showBanner(!live.measured_at ? '아직 수집된 TMS 자료가 없습니다.'
    : stale ? `마지막 측정값이 ${duration(ageMin)} 전 자료입니다. 아래 현황은 현재와 다를 수 있습니다.` : '');

  const unitCards = live.units.map((u, i) => {
    const st = STATUS[u.status] || STATUS['확인불가'];
    const value = `<span class="${st.cls}">${st.icon} ${esc(u.status)}</span>`;
    let sub = esc(u.raw) || '자료 없음';
    if (u.nox != null) sub = `NOx ${u.nox.toFixed(2)} ppm (허용기준 ${meta.nox_limit_ppm} ppm)`;
    if (u.since && u.since !== u.measured_at) {
      const span = duration((parseKst(u.measured_at) - parseKst(u.since)) / 60000);
      sub += u.since_exact ? `<br>${shortDt(u.since)}부터 ${span}째` : `<br>확인된 것만 ${span}째`;
    }
    if (u.measured_at && u.measured_at !== live.measured_at) sub += `<br>${shortDt(u.measured_at)} 자료`;
    return card(`k-u${i + 1}`, esc(u.name), value, sub);
  });

  const today = history[history.length - 1];
  const todayCard = today.observed_h
    ? card('k-rate', `오늘 가동시간 (${esc(today.label)})`, `${today.hours.toFixed(1)}h`,
      `2기 환산 · 오늘 ${today.observed_h}시간분 수집됨<br>환산열량 최대 ${num(today.gcal)} Gcal`)
    : card('k-rate', `오늘 가동시간 (${esc(today.label)})`, '-', '아직 오늘 자료가 없습니다');

  const collectCard = card('k-act', '수집 현황', `${meta.complete_days} / ${meta.history_days}일`,
    live.first_at ? `예측에 쓸 수 있는 날 수<br>${shortDt(live.first_at)}부터 ${num(live.slot_count)}회 측정값 누적` : '수집 대기 중');

  $('liveGrid').innerHTML = unitCards.join('') + todayCard + collectCard;
}

function showBanner(msg) {
  $('banner').hidden = !msg;
  $('banner').textContent = msg;
}

/* ---------------------------------------------------------------- 차트 공통 */
function chartWidth(svg, height) {
  const w = Math.max(280, Math.round(svg.getBoundingClientRect().width));
  svg.setAttribute('viewBox', `0 0 ${w} ${height}`);
  return w;
}
const gridLine = (x1, x2, y) => `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" class="grid"/>`;
const text = (x, y, s, cls, anchor = 'middle') => `<text x="${x}" y="${y}" class="${cls}" text-anchor="${anchor}">${s}</text>`;

function niceMax(v) {
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  return [1, 2, 4, 8, 10].map(m => m * p).find(m => m >= v);
}

/* ---------------------------------------------------------------- NOx 추이 */
function renderTrend() {
  const svg = $('trendChart'), H = 220, W = chartWidth(svg, H);
  const L = 34, R = 16, T = 12, B = 190;
  const end = data.live.measured_at ? parseKst(data.live.measured_at).getTime() : Date.now();
  const start = end - trendHours * 3600e3;
  const pts = data.trend.map(p => ({ ...p, ms: parseKst(p.t).getTime() })).filter(p => p.ms >= start);
  const values = pts.flatMap(p => [p.u1, p.u2]).filter(v => v != null);
  const maxV = niceMax(Math.max(4, ...values) * 1.1);
  const x = ms => L + (ms - start) / (end - start) * (W - L - R);
  const y = v => B - v / maxV * (B - T);

  let html = '';
  for (let i = 0; i <= 4; i++) {
    const v = maxV * i / 4;
    html += gridLine(L, W - R, y(v)) + text(L - 6, y(v) + 4, +v.toFixed(1), 'ax', 'end');
  }
  // 시간축: 한국시간 정각 기준 눈금
  const stepH = trendHours === 24 ? (W < 520 ? 6 : 3) : (W < 520 ? 24 : 12);
  const KST = 9 * 3600e3, step = stepH * 3600e3;
  for (let t = Math.ceil((start + KST) / step) * step - KST; t <= end; t += step) {
    const d = new Date(t + KST);
    const lbl = d.getUTCHours() === 0 ? `${pad2(d.getUTCMonth() + 1)}/${pad2(d.getUTCDate())}` : `${pad2(d.getUTCHours())}시`;
    html += text(x(t), B + 18, lbl, 'ax', x(t) > W - R - 12 ? 'end' : 'middle');
  }

  ['u1', 'u2'].forEach((k, i) => {
    const color = `var(--unit${i + 1})`;
    let path = '', prev = null;
    pts.forEach(p => {
      if (p[k] == null) { prev = null; return; }
      path += `${prev && p.ms - prev <= 2 * 3600e3 ? 'L' : 'M'}${x(p.ms).toFixed(1)},${y(p[k]).toFixed(1)}`;
      prev = p.ms;
    });
    html += `<path d="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    // 앞뒤가 끊긴 점은 선이 안 그려지므로 점으로 표시, 마지막 점은 항상 표시
    pts.forEach((p, j) => {
      if (p[k] == null) return;
      const linked = q => q && q[k] != null && Math.abs(q.ms - p.ms) <= 2 * 3600e3;
      if (j === pts.length - 1 || !(linked(pts[j - 1]) || linked(pts[j + 1])))
        html += `<circle cx="${x(p.ms)}" cy="${y(p[k])}" r="4.5" fill="${color}" class="ring"/>`;
    });
  });
  html += `<line id="cross" y1="${T}" y2="${B}" class="cross" visibility="hidden"/>`;
  svg.innerHTML = html;

  svg.onpointermove = ev => {
    if (!pts.length) return;
    const mx = (ev.clientX - svg.getBoundingClientRect().left);
    const p = pts.reduce((a, b) => Math.abs(x(b.ms) - mx) < Math.abs(x(a.ms) - mx) ? b : a);
    const c = $('cross');
    c.setAttribute('x1', x(p.ms)); c.setAttribute('x2', x(p.ms)); c.setAttribute('visibility', 'visible');
    const line = n => `${n}호기 ${p['u' + n] != null ? p['u' + n].toFixed(2) + ' ppm' : esc(p['s' + n] || '미수집')}`;
    showTip(`<b>${shortDt(p.t)}</b><br>${line(1)}<br>${line(2)}`, ev);
  };
  svg.onpointerleave = () => { $('cross')?.setAttribute('visibility', 'hidden'); hideTip(); };

  $('trendNote').textContent = pts.length < 4
    ? `${data.live.first_at ? shortDt(data.live.first_at) : '지금'}부터 수집을 시작했습니다. 자료가 쌓이면 추이선이 그려집니다.`
    : '선이 끊긴 구간은 정지·점검 중이거나 수집되지 않은 시간입니다.';
  if (data.live.measured_at) $('rawLink').href = `./data/tms/${data.live.measured_at.slice(0, 7)}.csv`;
}

/* ---------------------------------------------------------------- 히트맵 */
function renderHeatmap() {
  let html = '<div class="hm-cell hm-head">일자 / 시</div>';
  for (let h = 0; h < 24; h++) html += `<div class="hm-cell hm-head">${pad2(h)}</div>`;
  html += '<div class="hm-cell hm-head">가동시간</div>';

  [...data.history].reverse().forEach(row => {
    const lblCls = { '휴일': 'is-sun', '토요일': 'is-sat' }[row.day_type] || '';
    html += `<div class="hm-cell hm-label ${lblCls}">${esc(row.label)}</div>`;
    row.pattern.forEach((v, h) => {
      const cls = v == null ? 'lv-none' : v >= 1.5 ? 'lv-2' : v > 0 ? 'lv-1' : 'lv-0';
      const txt = v == null ? '' : v === 0 ? '-' : Number.isInteger(v) ? v + '기' : v;
      const unit = n => {
        const u = row.units[n]?.[h];
        return `${n}호기 ${u == null ? '미수집' : u === 0 ? '정지' : u === 1 ? '가동' : '가동↔정지'}`;
      };
      const tip = row.source === '수기' ? `${txt || '-'} (수기 입력)` : `${unit(1)}<br>${unit(2)}`;
      html += `<div class="hm-cell ${cls}" data-tip="<b>${esc(row.label)} ${pad2(h)}시</b><br>${tip}">${txt}</div>`;
    });
    const sum = !row.source ? '<span class="dim">미수집</span>'
      : row.complete ? `${row.hours.toFixed(1)}h${row.source === '수기' ? ' <span class="dim">수기</span>' : ''}`
        : `${row.hours.toFixed(1)}h <span class="dim">/ ${row.observed_h}h 수집</span>`;
    html += `<div class="hm-cell hm-sum">${sum}</div>`;
  });
  $('heatmapGrid').innerHTML = html;
  $('heatmapNote').textContent = `${data.history[0].label} ~ ${data.history[data.history.length - 1].label}, 최근 날짜가 위`;
}

/* ---------------------------------------------------------------- 주간 예측 */
function receipts() {
  const map = new Map(privateReceipts.map(r => [r.date, { ...r }]));
  Object.entries(localReceipts()).forEach(([date, gcal]) => map.set(date, { date, gcal, local: true }));
  // 연말·연초가 섞여도 순서가 맞도록 1~6월을 12월 뒤로 정렬
  const order = d => { const [m, day] = d.split('/').map(Number); return (m <= 6 ? m + 12 : m) * 100 + day; };
  return [...map.values()].sort((a, b) => order(a.date) - order(b.date));
}
function localReceipts() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
}

function renderForecastCards() {
  const { summary: s, meta } = data;
  const tag = s.assumed_days ? ` <span class="tag-warn">${s.assumed_days === 7 ? '가정값' : `${s.assumed_days}일 가정값`}</span>` : '';
  const acts = privateReceipts ? receipts() : [];
  const sum = acts.reduce((a, r) => a + r.gcal, 0);
  const span = acts.length ? `${acts[0].date}~${acts[acts.length - 1].date}, ${acts.length}일` : '자료 없음';
  $('forecastGrid').innerHTML =
    card('k-main', `주간 예상 열생산량${tag}`, `${num(s.total_gcal)} Gcal`, `${meta.period}<br>${s.total_hours.toFixed(1)}h (2기 환산) · 일평균 ${num(s.avg_daily_gcal)} Gcal`) +
    card('k-rate', `주간 평균 가동률${tag}`, `${s.avg_rate_pct.toFixed(1)}%`, `평일 ${s.weekday_rate_pct.toFixed(1)}% · 주말 ${s.weekend_rate_pct.toFixed(1)}%`) +
    card('k-range', `일일 예측 최고 / 최저${tag}`, `${num(s.max_day.gcal)} / ${num(s.min_day.gcal)} Gcal`, `최고 ${s.max_day.date} · 최저 ${s.min_day.date}`) +
    (!privateReceipts ? '' : card('k-act', `당사 실측 수열 (${span})`, `${num(sum)} Gcal`, acts.length ? `일평균 ${num((sum / acts.length).toFixed(1))} Gcal · 최고 ${num(Math.max(...acts.map(r => r.gcal)))} Gcal` : ''));

  $('basisNote').textContent = s.assumed_days
    ? `※ 빗금 막대 ${s.assumed_days}일은 실측이 아닌 가정 패턴입니다. TMS 자료가 하루 단위로 쌓이면 실측 평균으로 자동 교체됩니다.`
    : '※ 최근 14일 TMS 실측의 동일 요일 평균(없으면 평일·주말 평균) 가동시간 × 300 Gcal/h';
}

function renderForecastChart() {
  const svg = $('barChart'), H = 255, W = chartWidth(svg, H), L = 44, B = 208, T = 24;
  const isRate = chartMetric === 'rate';
  const maxV = isRate ? 100 : data.meta.max_daily_gcal;
  const colors = { '평일': 'var(--weekday)', '토요일': 'var(--saturday)', '휴일': 'var(--holiday)' };
  const y = v => B - v / maxV * (B - T);

  let html = '<defs>' + Object.entries(colors).map(([k, c]) =>
    `<pattern id="hatch-${k}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="${c}" opacity="0.22"/><rect width="2.2" height="6" fill="${c}"/></pattern>`).join('') + '</defs>';
  (isRate ? [0, 25, 50, 75, 100] : [0, 1800, 3600, 5400, 7200]).forEach(v => {
    html += gridLine(L, W - 4, y(v)) + text(L - 6, y(v) + 4, isRate ? v + '%' : num(v), 'ax', 'end');
  });
  const step = (W - L - 8) / data.forecast.length, barW = Math.min(40, step * 0.6);
  data.forecast.forEach((r, i) => {
    const cx = L + 4 + step * (i + 0.5), val = isRate ? r.rate_pct : r.gcal, top = y(val);
    const fill = r.measured ? colors[r.day_type] : `url(#hatch-${r.day_type})`;
    const tip = `<b>${esc(r.date)} ${esc(r.day_type)}</b><br>${num(r.gcal)} Gcal · ${r.rate_pct.toFixed(1)}% · ${r.hours.toFixed(1)}h<br>${esc(r.basis)}`;
    html += `<path d="M${cx - barW / 2},${B}V${top + 4}q0,-4 4,-4h${barW - 8}q4,0 4,4V${B}z" fill="${fill}"/>`;
    html += text(cx, top - 6, isRate ? `${r.rate_pct.toFixed(0)}%` : num(r.gcal), 'val');
    html += text(cx, B + 17, r.date.slice(0, 5), 'lbl') + text(cx, B + 33, step < 58 ? r.date.slice(6, 7) : `${r.date.slice(6, 7)} · ${r.hours.toFixed(0)}h`, 'ax');
    html += `<rect x="${cx - step / 2}" y="${T}" width="${step}" height="${B - T + 36}" fill="transparent" data-tip="${esc(tip)}"/>`;
  });
  svg.innerHTML = html;
}

function renderActualChart() {
  $('actualCard').hidden = !privateReceipts;
  $('chartGrid').classList.toggle('single', !privateReceipts);
  if (!privateReceipts) return;
  const svg = $('actualChart'), H = 225, W = chartWidth(svg, H), L = 44, B = 190, T = 22;
  const all = receipts(), list = all.slice(-Math.max(4, Math.floor((W - L) / 48)));
  $('btnClearActual').hidden = !Object.keys(localReceipts()).length;
  if (!list.length) { svg.innerHTML = text(W / 2, H / 2, '등록된 수열 실적이 없습니다', 'ax'); return; }
  const maxV = niceMax(Math.max(...list.map(r => r.gcal), 100) * 1.1);
  const y = v => B - v / maxV * (B - T);
  let html = '';
  for (let i = 0; i <= 4; i++) html += gridLine(L, W - 4, y(maxV * i / 4)) + text(L - 6, y(maxV * i / 4) + 4, num(maxV * i / 4), 'ax', 'end');
  const step = (W - L - 8) / list.length, barW = Math.min(40, step * 0.6);
  list.forEach((r, i) => {
    const cx = L + 4 + step * (i + 0.5), top = Math.min(y(r.gcal), B - 4);
    html += `<path d="M${cx - barW / 2},${B}V${top + 4}q0,-4 4,-4h${barW - 8}q4,0 4,4V${B}z" fill="var(--actual)" opacity="${r.local ? 0.55 : 1}"/>`;
    html += text(cx, top - 6, num(r.gcal), 'val') + text(cx, B + 17, esc(r.date), 'lbl');
    html += `<rect x="${cx - step / 2}" y="${T}" width="${step}" height="${B - T + 20}" fill="transparent" data-tip="${esc(`<b>${esc(r.date)}</b><br>${num(r.gcal)} Gcal${r.local ? '<br>이 브라우저에서 입력' : ''}`)}"/>`;
  });
  svg.innerHTML = html;
}

/* ---------------------------------------------------------------- 툴팁 */
function showTip(html, ev) {
  const tip = $('tip');
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.max(6, Math.min(ev.clientX + 14, innerWidth - r.width - 8)) + 'px';
  tip.style.top = (ev.clientY + r.height + 22 > innerHeight ? ev.clientY - r.height - 10 : ev.clientY + 16) + 'px';
}
function hideTip() { $('tip').hidden = true; }
document.addEventListener('pointermove', ev => {
  if (ev.target.closest?.('#trendChart')) return;
  const el = ev.target.closest?.('[data-tip]');
  el ? showTip(el.dataset.tip, ev) : hideTip();
});

/* ---------------------------------------------------------------- 불러오기 */
function renderAll() {
  renderLive(); renderTrend(); renderHeatmap(); renderForecastCards(); renderActualChart(); renderForecastChart();
}

async function load() {
  if (location.protocol === 'file:') {
    $('pillLive').textContent = '▲ 파일 직접 열기';
    showBanner('index.html을 직접 열면 자료를 읽을 수 없습니다. 같은 폴더의 ‘PC에서_실행.bat’으로 열어 주세요.');
    return;
  }
  try {
    const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
    if (IS_LOCAL) privateReceipts = await fetch('/private/receipts.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
    renderAll();
  } catch (e) {
    if (data) renderLive();          // 화면은 마지막 자료로 유지
    showBanner(`자료를 불러오지 못했습니다 (${e.message}). 잠시 후 자동으로 다시 시도합니다.`);
    if (!data) { $('pillLive').className = 'pill pill-warn'; $('pillLive').textContent = '▲ 연결 안 됨'; }
  }
}

function exportCSV() {
  if (!data) return;
  let csv = '﻿일자,구분,예상_2기환산시간(h),예상_가동률(%),예상열량(Gcal),근거\n';
  data.forecast.forEach(r => { csv += `${r.date},${r.day_type},${r.hours.toFixed(1)},${r.rate_pct.toFixed(1)},${r.gcal},${r.basis}\n`; });
  const s = data.summary;
  csv += `합계/평균,7일,${s.total_hours.toFixed(1)},${s.avg_rate_pct.toFixed(1)},${s.total_gcal},\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  a.download = `에스파워_주간예측_${data.meta.today}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function bindSegment(id, apply) {
  $(id).addEventListener('click', ev => {
    const btn = ev.target.closest('button');
    if (!btn || !data) return;
    $(id).querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
    apply(btn.dataset.v);
  });
}

$('btnRefresh').addEventListener('click', load);
$('btnExport').addEventListener('click', exportCSV);
bindSegment('segTrend', v => { trendHours = +v; renderTrend(); });
bindSegment('segMetric', v => { chartMetric = v; renderForecastChart(); });

$('formActual').addEventListener('submit', ev => {
  ev.preventDefault();
  const m = $('newActDate').value.trim().match(/^(\d{1,2})\/(\d{1,2})/);
  const g = parseFloat($('newActGcal').value);
  if (!m || !(g >= 0)) { alert('일자(예: 12/09)와 수열량(Gcal)을 입력해 주세요.'); return; }
  const saved = localReceipts();
  saved[`${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}`] = Math.round(g);
  localStorage.setItem(STORE_KEY, JSON.stringify(saved));
  $('newActGcal').value = '';
  if (data) renderAll();
});
$('btnClearActual').addEventListener('click', () => { localStorage.removeItem(STORE_KEY); renderAll(); });

const yesterday = new Date(Date.now() - 86400e3);
$('newActDate').value = `${pad2(yesterday.getMonth() + 1)}/${pad2(yesterday.getDate())}`;

load();
setInterval(load, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
// 화면 폭이 바뀌면 차트를 새 폭에 맞춰 다시 그림
let drawnWidth = 0;
new ResizeObserver(entries => {
  const w = Math.round(entries[0].contentRect.width);
  if (w === drawnWidth) return;
  drawnWidth = w;
  if (data) renderAll();
}).observe(document.querySelector('.container'));
