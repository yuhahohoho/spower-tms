/* 에스파워 TMS 가동 현황 — data/forecast.json·history.json 을 주기적으로 다시 읽어 화면을 그린다 */
'use strict';

const DATA_URL = './data/forecast.json';
const HISTORY_URL = './data/history.json';
const REFRESH_MS = 3 * 60 * 1000;   // 화면 자동 갱신 주기
const STALE_MIN = 180;              // 공개 시차(보통 1~2시간)를 감안한 수집 지연 경고 기준
const STORE_KEY = 'spower_actual_receipts';

// 당사 수열량은 공개하지 않는다: PC에서 실행할 때만 채워지고, 공개 홈페이지에서는 항상 null
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
let privateReceipts = null;

let data = null;
let days = [];              // 일별 가동 기록 (수집 첫날 ~ 오늘)
let imported = null;        // 다른 곳에서 불러온 과거 자료의 기간
let view = 'main';          // main | month
let twoWeekPage = 0;        // 0 = 최근 2주, 1 = 그 이전 2주 …
let month = null;           // 선택한 달 'YYYY-MM'
let trendHours = 24;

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
  '가동': { cls: 'st-run', text: '가동' },
  '정지': { cls: 'st-stop', text: '– 정지' },
  '확인불가': { cls: 'st-unk', text: '▲ 확인불가' },
  '미수집': { cls: 'st-unk', text: '▲ 미수집' },
};
const fullDt = s => `${s.slice(0, 4)}년 ${s.slice(5, 7)}월 ${s.slice(8, 10)}일(${'일월화수목금토'[new Date(s.slice(0, 10)).getUTCDay()]}) ${s.slice(11, 16)}`;

// 가동시간 한 칸. 확인불가·미수집이 섞였으면 ※ (slots: 하루 중 어디까지 볼지, 30분 단위)
function hoursCell(row, hours, slots = 48) {
  if (!row?.source || hours == null) return '<td>-</td>';
  const gap = row.units?.some(u => /[?.]/.test(u.slice(0, slots)));
  const scaled = row.complete && row.observed_h < 24 && row.units;
  const tip = `<b>${esc(row.label)}</b><br>${row.observed_h}시간분 확인${scaled ? '<br>24시간 기준으로 환산한 값' : ''}`;
  return `<td><span class="hrs" data-tip="${esc(tip)}">${gap ? '<i>※</i> ' : ''}<b>${hours.toFixed(1)}</b> h</span></td>`;
}

function renderLive() {
  const { live, meta } = data;
  const ageMin = live.measured_at ? (Date.now() - parseKst(live.measured_at)) / 60000 : Infinity;
  const stale = ageMin > STALE_MIN;

  const pill = $('pillLive');
  pill.className = 'pill ' + (stale ? 'pill-warn' : 'pill-actual');
  pill.textContent = live.measured_at
    ? `${stale ? '▲ 수집 지연' : '● 자동 수집 중'} · ${duration(ageMin)} 전 측정값`
    : '▲ 수집된 자료 없음';
  $('asOf').textContent = live.measured_at ? fullDt(live.measured_at) : '자료 없음';
  $('topNote').innerHTML = live.first_at
    ? `※ <b>${fullDt(live.first_at).slice(0, 13)}</b> 자료부터 조회 가능 · 측정값 ${num(live.slot_count)}회 누적` : '';

  showBanner(!live.measured_at ? '아직 수집된 TMS 자료가 없습니다.'
    : stale ? `마지막 측정값이 ${duration(ageMin)} 전 자료입니다. 아래 현황은 현재와 다를 수 있습니다.` : '');

  const today = days[days.length - 1], prev = days[days.length - 2];
  const at = live.measured_at || '';
  const slots = at.startsWith(today.iso_date) ? at.slice(11, 13) * 2 + (at.slice(14, 16) >= 30 ? 2 : 1) : 0;
  const base = at ? `<small>${at.slice(5)} 기준</small>` : '';
  const unitHeat = meta.max_hourly_gcal / live.units.length;

  const rows = live.units.map((u, i) => {
    const st = STATUS[u.status] || STATUS['확인불가'];
    let remark = '';
    if (u.since && u.since !== u.measured_at) {
      const span = duration((parseKst(u.measured_at) - parseKst(u.since)) / 60000);
      remark = u.since_exact ? `${shortDt(u.since)}부터 ${span}째` : `확인된 것만 ${span}째`;
    }
    if (u.measured_at && u.measured_at !== at) remark += `${remark && '<br>'}${shortDt(u.measured_at)} 자료`;
    return `<tr>${i ? '' : `<th class="grp wide" rowspan="${live.units.length + 1}">에스파워</th>`}<th>${esc(u.name)}</th>` +
      `<td><span class="st ${st.cls}">${esc(st.text)}</span></td>` +
      `<td>${u.nox != null ? `<b>${u.nox.toFixed(2)}</b> ppm` : `<span class="dim">${esc(u.raw) || '-'}</span>`}</td>` +
      hoursCell(today, today.unit_h?.[i], slots) + hoursCell(prev, prev?.unit_h?.[i]) +
      `<td class="wide">${unitHeat} Gcal/h</td><td class="remark">${remark || '-'}</td></tr>`;
  });
  const states = live.units.map(u => u.status);
  const running = states.every(s => s === '가동' || s === '정지') ? `${states.filter(s => s === '가동').length}기 가동` : '-';
  const gcal = today.source ? `오늘 환산열량<br>최대 ${num(today.gcal)} Gcal` : '-';
  $('liveTable').innerHTML = `<thead><tr><th class="wide">사업장</th><th>구분</th><th>현재상태${base}</th><th>NOx 농도<small>허용기준 ${meta.nox_limit_ppm} ppm</small></th>` +
    `<th>금일 가동시간${base}</th><th>전일 가동시간<small>${prev ? prev.iso_date.slice(5) : ''}</small></th><th class="wide">최대 열출력</th><th>비고</th></tr></thead>` +
    `<tbody>${rows.join('')}<tr class="total"><th>2기 환산</th><td><b>${running}</b></td><td>-</td>${hoursCell(today, today.hours, slots)}${hoursCell(prev, prev?.hours)}` +
    `<td class="wide">${meta.max_hourly_gcal} Gcal/h</td><td class="remark">${gcal}</td></tr></tbody>`;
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

const DAY_COLOR = { '평일': 'var(--weekday)', '토요일': 'var(--saturday)', '휴일': 'var(--holiday)' };
const hatchDefs = prefix => '<defs>' + Object.entries(DAY_COLOR).map(([k, c]) =>
  `<pattern id="${prefix}-${k}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="${c}" opacity="0.22"/><rect width="2.2" height="6" fill="${c}"/></pattern>`).join('') + '</defs>';
// 위쪽만 둥근 막대
function bar(cx, w, top, bottom, attrs) {
  const r = Math.min(2, w / 2, bottom - top);
  return r <= 0 ? '' : `<path d="M${cx - w / 2},${bottom}V${top + r}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}V${bottom}z" ${attrs}/>`;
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

/* ---------------------------------------------------------------- 가동 기록 (2주·월별 공용) */
// 30분 상태 글자: 1 가동 / 0 정지 / e 정지(추정) / ? 확인불가 / . 미수집
const isKnown = c => c === '1' || c === '0' || c === 'e';
const count = (s, c) => s.split(c).length - 1;
const ratio = (a, b) => b ? a / b * 100 : 0;

// 한 호기의 한 시간(30분 두 칸) → { v: 0~1 또는 null, text }
function unitHour(code) {
  const known = [...code].filter(isKnown);
  if (!known.length) return { v: null, text: code.includes('?') ? '확인불가' : '미수집' };
  const on = known.filter(c => c === '1').length;
  const label = on === known.length ? '가동' : on ? '가동↔정지' : known.includes('e') ? '정지(추정)' : '정지';
  return { v: on / known.length, text: label };
}

// 여러 날을 합친 값. 하루 대부분이 수집된 날은 24시간, 일부만 수집된 날은 수집된 시간만 더한다
function aggregate(rows) {
  const t = { hours: 0, basis: 0, unit: [0, 0], unitBasis: 0, two: 0, one: 0, observed: 0, expected: 0, stop: 0, estimated: 0 };
  rows.forEach(r => {
    const isToday = r === days[days.length - 1];
    t.expected += isToday ? Math.min(24, Math.max(0, (Date.now() - parseKst(r.iso_date + ' 00:00')) / 3600e3)) : 24;
    if (!r.source) return;
    const basis = r.complete ? 24 : r.observed_h;
    t.basis += basis;
    t.observed += r.observed_h;
    t.two += r.two_h;
    t.one += r.one_h;
    t.hours += r.two_h + r.one_h / 2;
    if (!r.units) return;             // 수기 입력일은 호기 구분이 없음
    t.unitBasis += basis;
    r.units.forEach((u, i) => {
      t.unit[i] += r.unit_h[i];
      t.estimated += count(u, 'e');
      t.stop += count(u, 'e') + count(u, '0');
    });
  });
  t.off = t.basis - t.two - t.one;
  t.rate = ratio(t.hours, t.basis);
  t.unitRate = t.unit.map(h => ratio(h, t.unitBasis));
  t.gcal = t.hours * data.meta.max_hourly_gcal;
  return t;
}

function heatmapHtml(rows) {
  let html = '<div class="hm-cell hm-head hm-label">일자 / 시</div>';
  for (let h = 0; h < 24; h++) html += `<div class="hm-cell hm-head">${pad2(h)}</div>`;
  html += '<div class="hm-cell hm-head">가동시간</div>';

  [...rows].reverse().forEach(row => {
    const lblCls = { '휴일': 'is-sun', '토요일': 'is-sat' }[row.day_type] || '';
    html += `<div class="hm-cell hm-label ${lblCls}">${esc(row.label)}</div>`;
    for (let h = 0; h < 24; h++) {
      let v, tip;
      if (row.units) {
        const u = row.units.map(c => unitHour(c.slice(h * 2, h * 2 + 2)));
        v = u.some(x => x.v == null) ? null : u[0].v + u[1].v;
        tip = `1호기 ${u[0].text}<br>2호기 ${u[1].text}`;
      } else { v = row.pattern[h]; tip = `${v}기 가동 (수기 입력)`; }
      const cls = v == null ? 'lv-none' : v >= 1.5 ? 'lv-2' : v > 0 ? 'lv-1' : 'lv-0';
      const txt = v == null ? '' : v === 0 ? '-' : Number.isInteger(v) ? v + '기' : v;
      html += `<div class="hm-cell ${cls}" data-tip="<b>${esc(row.label)} ${pad2(h)}시</b><br>${tip}">${txt}</div>`;
    }
    const sum = !row.source ? '<span class="dim">미수집</span>'
      : row.complete ? `${row.hours.toFixed(1)}h${row.source === '수기' ? ' <span class="dim">수기</span>' : ''}`
        : `${row.hours.toFixed(1)}h <span class="dim">/ ${row.observed_h}h 수집</span>`;
    html += `<div class="hm-cell hm-sum">${sum}</div>`;
  });
  return html;
}

const estimateNote = t => t.estimated
  ? `정지 시간의 ${Math.round(ratio(t.estimated, t.stop))}%는 측정값이 비어 있어 정지로 추정한 것입니다.` : '';

function renderTwoWeeks() {
  const maxPage = Math.max(0, Math.ceil(days.length / 14) - 1);
  twoWeekPage = Math.min(twoWeekPage, maxPage);
  const end = days.length - twoWeekPage * 14;
  const rows = days.slice(Math.max(0, end - 14), end);

  $('btnOlder').disabled = twoWeekPage >= maxPage;
  $('btnNewer').disabled = twoWeekPage === 0;
  $('twoWeekRange').textContent = `${rows[0].label} ~ ${rows[rows.length - 1].label}${twoWeekPage ? '' : ' · 최근'}`;
  $('heatmapGrid').innerHTML = heatmapHtml(rows);
  $('heatmapNote').textContent = `최근 날짜가 위입니다. ${estimateNote(aggregate(rows))}`;
}

/* ---------------------------------------------------------------- 월별 가동현황 */
const monthName = m => `${m.slice(0, 4)}년 ${+m.slice(5)}월`;
const monthKeys = () => [...new Set(days.map(r => r.iso_date.slice(0, 7)))];
const monthRows = m => days.filter(r => r.iso_date.startsWith(m));

function renderMonth() {
  const keys = monthKeys();
  if (!keys.includes(month)) month = keys[keys.length - 1];
  const i = keys.indexOf(month);
  $('selMonth').innerHTML = [...keys].reverse().map(k => `<option value="${k}"${k === month ? ' selected' : ''}>${monthName(k)}</option>`).join('');
  $('btnPrevMonth').disabled = i === 0;
  $('btnNextMonth').disabled = i === keys.length - 1;

  const rows = monthRows(month), t = aggregate(rows), mm = `${+month.slice(5)}월`;
  $('monthTitle').textContent = `${monthName(month)} 가동 현황`;
  const group = `<th class="grp wide" rowspan="3">${mm}</th>`;
  const seen = `<td class="remark" rowspan="3">${num(Math.round(t.expected))}시간 중<br>${num(Math.round(t.observed))}시간 (${Math.round(ratio(t.observed, t.expected))}%)</td>`;
  const line = (name, hours, rate, gcal, head = '', tail = '', cls = '') =>
    `<tr class="${cls}">${head}<th>${name}</th><td><b>${hours.toFixed(1)}</b> h</td><td><b>${rate.toFixed(1)}</b> %</td><td>${num(Math.round(gcal))} Gcal</td>${tail}</tr>`;
  const unitGcal = data.meta.max_hourly_gcal / 2;
  $('monthSummary').innerHTML = '<thead><tr><th class="wide">조회월</th><th>구분</th><th>가동시간</th><th>가동률</th><th>환산열량<small>최대</small></th><th>확인된 시간</th></tr></thead><tbody>' + (t.basis
    ? line('1호기', t.unit[0], t.unitRate[0], t.unit[0] * unitGcal, group, seen) +
      line('2호기', t.unit[1], t.unitRate[1], t.unit[1] * unitGcal) +
      line('2기 환산', t.hours, t.rate, t.gcal, '', '', 'total')
    : '<tr><td colspan="6" class="dim">이 달에는 수집된 자료가 없습니다</td></tr>') + '</tbody>';

  renderMonthChart(rows);
  $('monthHeatmap').innerHTML = heatmapHtml(rows);
  $('monthNote').textContent = `최근 날짜가 위입니다. ${estimateNote(t)}`;

  const h = v => `<td>${v.toFixed(1)}h</td>`;
  $('monthTable').innerHTML = '<thead><tr><th>월</th><th>2기 환산</th><th>가동률</th><th>1호기</th><th>2호기</th><th>2기 동시</th><th>1기만</th><th>전체 정지</th><th>환산열량(최대)</th><th>확인된 시간</th></tr></thead><tbody>' +
    [...keys].reverse().map(k => {
      const a = aggregate(monthRows(k));
      return `<tr class="${k === month ? 'on' : ''}"><th><button type="button" data-month="${k}">${monthName(k)}</button></th>${h(a.hours)}<td>${a.rate.toFixed(1)}%</td>${h(a.unit[0])}${h(a.unit[1])}${h(a.two)}${h(a.one)}${h(a.off)}<td>${num(Math.round(a.gcal))} Gcal</td><td>${Math.round(ratio(a.observed, a.expected))}%</td></tr>`;
    }).join('') + '</tbody>';
}

function renderMonthChart(rows) {
  const svg = $('monthChart'), H = 230, W = chartWidth(svg, H), L = 34, T = 20, B = 196;
  const [yy, mm] = month.split('-').map(Number);
  const n = new Date(Date.UTC(yy, mm, 0)).getUTCDate();     // 그 달의 날 수
  const step = (W - L - 4) / n, barW = Math.min(28, step - 2);
  const y = v => B - v / 24 * (B - T);
  const byDay = new Map(rows.map(r => [+r.iso_date.slice(8), r]));

  let html = hatchDefs('mhatch');
  [0, 6, 12, 18, 24].forEach(v => { html += gridLine(L, W - 4, y(v)) + text(L - 6, y(v) + 4, v + 'h', 'ax', 'end'); });
  for (let d = 1; d <= n; d++) {
    const cx = L + step * (d - 0.5), r = byDay.get(d);
    if (step >= 18 || d === 1 || d % 5 === 0) html += text(cx, B + 18, d, 'ax');
    if (!r) continue;
    let tip = `<b>${esc(r.label)}</b><br>`;
    if (!r.source) {
      html += `<rect x="${cx - barW / 2}" y="${T}" width="${barW}" height="${B - T}" class="empty"/>`;
      tip += '미수집';
    } else {
      const top = y(r.hours);
      html += bar(cx, barW, top, B, `fill="${r.complete ? DAY_COLOR[r.day_type] : `url(#mhatch-${r.day_type})`}"`);
      if (step >= 30) html += text(cx, top - 6, r.hours.toFixed(1), 'val');
      tip += `2기 환산 ${r.hours.toFixed(1)}h · 최대 ${num(r.gcal)} Gcal` +
        (r.unit_h ? `<br>1호기 ${r.unit_h[0].toFixed(1)}h · 2호기 ${r.unit_h[1].toFixed(1)}h` : '') +
        (r.complete ? '' : `<br>${r.observed_h}시간분만 수집됨`);
    }
    html += `<rect x="${cx - step / 2}" y="${T}" width="${step}" height="${B - T + 24}" fill="transparent" data-tip="${esc(tip)}"/>`;
  }
  svg.innerHTML = html;
}

function exportMonthCSV() {
  if (!days.length || !month) return;
  const rows = monthRows(month), t = aggregate(rows);
  let csv = '일자,구분,1호기_가동시간(h),2호기_가동시간(h),2기환산_가동시간(h),환산열량_최대(Gcal),확인된_시간(h),비고\n';
  rows.forEach(r => {
    const u = r.source && r.unit_h ? r.unit_h.map(v => v.toFixed(1)) : ['', ''];
    csv += [r.iso_date, r.day_type, ...u, r.source ? r.hours.toFixed(1) : '', r.source ? r.gcal : '', r.observed_h,
      !r.source ? '미수집' : r.source === '수기' ? '수기 입력' : r.complete ? '' : '일부만 수집'].join(',') + '\n';
  });
  csv += `합계,가동률 ${t.rate.toFixed(1)}%,${t.unit[0].toFixed(1)},${t.unit[1].toFixed(1)},${t.hours.toFixed(1)},${Math.round(t.gcal)},${t.observed.toFixed(1)},\n`;
  saveCSV(`에스파워_월별가동현황_${month}.csv`, csv);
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

function renderForecast() {
  const assumed = data.summary.assumed_days;
  $('legendAssumed').hidden = !assumed;
  $('basisNote').textContent = assumed
    ? `※ 빗금 막대 ${assumed}일은 실측이 아닌 가정 패턴입니다. TMS 자료가 하루 단위로 쌓이면 실측 평균으로 자동 교체됩니다.`
    : `※ 최근 ${data.meta.history_days}일 중 충분히 수집된 ${data.meta.complete_days}일의 같은 요일 평균 (없으면 평일·주말 평균)`;

  const svg = $('barChart'), H = 140, W = chartWidth(svg, H), L = 38, B = 102, T = 20;
  const y = v => B - v / 100 * (B - T);
  let html = hatchDefs('hatch');
  [0, 50, 100].forEach(v => { html += gridLine(L, W - 4, y(v)) + text(L - 6, y(v) + 4, v + '%', 'ax', 'end'); });
  const step = (W - L - 8) / data.forecast.length, barW = Math.min(40, step * 0.6);
  data.forecast.forEach((r, i) => {
    const cx = L + 4 + step * (i + 0.5), top = y(r.rate_pct);
    const fill = r.measured ? DAY_COLOR[r.day_type] : `url(#hatch-${r.day_type})`;
    const tip = `<b>${esc(r.date)} ${esc(r.day_type)}</b><br>가동률 ${r.rate_pct.toFixed(1)}% · ${r.hours.toFixed(1)}h<br>${esc(r.basis)}`;
    html += bar(cx, barW, top, B, `fill="${fill}"`) + text(cx, top - 5, `${r.rate_pct.toFixed(0)}%`, 'val');
    html += text(cx, B + 16, r.date.slice(0, 5), 'lbl') + text(cx, B + 31, r.date.slice(6, 7), 'ax');
    html += `<rect x="${cx - step / 2}" y="${T}" width="${step}" height="${B - T + 34}" fill="transparent" data-tip="${esc(tip)}"/>`;
  });
  svg.innerHTML = html;
}

function renderActualChart() {
  $('actualCard').hidden = !privateReceipts;
  if (!privateReceipts) return;
  const svg = $('actualChart'), H = 225, W = chartWidth(svg, H), L = 44, B = 190, T = 22;
  const all = receipts(), list = all.slice(-Math.max(4, Math.floor((W - L) / 48)));
  const sum = all.reduce((a, r) => a + r.gcal, 0);
  $('actualSum').textContent = all.length ? `${all[0].date}~${all[all.length - 1].date}, ${all.length}일 합계 ${num(sum)} Gcal · 일평균 ${num((sum / all.length).toFixed(1))} Gcal` : '';
  $('btnClearActual').hidden = !Object.keys(localReceipts()).length;
  if (!list.length) { svg.innerHTML = text(W / 2, H / 2, '등록된 수열 실적이 없습니다', 'ax'); return; }
  const maxV = niceMax(Math.max(...list.map(r => r.gcal), 100) * 1.1);
  const y = v => B - v / maxV * (B - T);
  let html = '';
  for (let i = 0; i <= 4; i++) html += gridLine(L, W - 4, y(maxV * i / 4)) + text(L - 6, y(maxV * i / 4) + 4, num(maxV * i / 4), 'ax', 'end');
  const step = (W - L - 8) / list.length, barW = Math.min(40, step * 0.6);
  list.forEach((r, i) => {
    const cx = L + 4 + step * (i + 0.5), top = Math.min(y(r.gcal), B - 4);
    html += bar(cx, barW, top, B, `fill="var(--actual)" opacity="${r.local ? 0.55 : 1}"`);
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
// 숨겨진 화면은 폭을 알 수 없으므로 보이는 탭만 그린다
function renderAll() {
  renderLive();
  $('importNote').hidden = !imported;
  if (imported) $('importNote').innerHTML = `<b>과거 자료</b> : ${imported.map(d => d.slice(2).replaceAll('-', '.')).join('~')} 자료는 기존 TMS 홈페이지의 수집 기록을 불러온 것으로, 측정값이 비어 있던 시간은 정지로 추정`;
  if (view === 'month') { renderMonth(); return; }
  renderTwoWeeks(); renderTrend(); renderForecast(); renderActualChart();
}

function setView(v) {
  view = v;
  $('viewMain').hidden = v !== 'main';
  $('viewMonth').hidden = v !== 'month';
  $('tabMain').setAttribute('aria-selected', v === 'main');
  $('tabMonth').setAttribute('aria-selected', v === 'month');
  if (data) renderAll();
}
const viewFromHash = () => location.hash === '#month' ? 'month' : 'main';

async function load() {
  if (location.protocol === 'file:') {
    $('pillLive').textContent = '▲ 파일 직접 열기';
    showBanner('index.html을 직접 열면 자료를 읽을 수 없습니다. 같은 폴더의 ‘PC에서_실행.bat’으로 열어 주세요.');
    return;
  }
  try {
    const [f, h] = await Promise.all([DATA_URL, HISTORY_URL].map(async url => {
      const res = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }));
    ({ days, imported } = h);
    data = f;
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
  let csv = '일자,구분,예상_2기환산시간(h),예상_가동률(%),예상열량(Gcal),근거\n';
  data.forecast.forEach(r => { csv += `${r.date},${r.day_type},${r.hours.toFixed(1)},${r.rate_pct.toFixed(1)},${r.gcal},${r.basis}\n`; });
  const s = data.summary;
  csv += `합계/평균,7일,${s.total_hours.toFixed(1)},${s.avg_rate_pct.toFixed(1)},${s.total_gcal},\n`;
  saveCSV(`에스파워_주간예측_${data.meta.today}.csv`, csv);
}

// 엑셀에서 한글이 깨지지 않도록 BOM을 붙여 저장
function saveCSV(name, csv) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' }));
  a.download = name;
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
$('btnOlder').addEventListener('click', () => { twoWeekPage++; renderTwoWeeks(); });
$('btnNewer').addEventListener('click', () => { twoWeekPage--; renderTwoWeeks(); });
[['tabMain', 'main'], ['tabMonth', 'month']].forEach(([id, v]) => $(id).addEventListener('click', () => {
  window.history.replaceState(null, '', v === 'month' ? '#month' : location.pathname + location.search);
  setView(v);
}));
window.addEventListener('hashchange', () => setView(viewFromHash()));
const moveMonth = n => { const k = monthKeys(); month = k[k.indexOf(month) + n] ?? month; renderMonth(); };
$('btnPrevMonth').addEventListener('click', () => moveMonth(-1));
$('btnNextMonth').addEventListener('click', () => moveMonth(1));
$('selMonth').addEventListener('change', ev => { month = ev.target.value; renderMonth(); });
$('btnMonthCsv').addEventListener('click', exportMonthCSV);
$('monthTable').addEventListener('click', ev => {
  const m = ev.target.closest('[data-month]')?.dataset.month;
  if (m) { month = m; renderMonth(); $('viewMonth').scrollIntoView({ behavior: 'smooth' }); }
});
bindSegment('segTrend', v => { trendHours = +v; renderTrend(); });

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

if (innerWidth <= 720) $('notes').open = false;   // 좁은 화면에서는 안내를 접어 둔다
setView(viewFromHash());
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
}).observe(document.querySelector('main'));
