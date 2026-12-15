/*
  みちのく有料道路 状況モニター - 画面処理
  作成日 : 2026-12-06
  更新日 : 2026-12-15
  バージョン : β1.4.0
  変更履歴 : β1.4.0 観測カードの背景を気温（0℃以下）に応じて0.1℃単位で色分け、凍結注意の表示を廃止
             β1.3.1 GAS の URL を設定
             β1.3.0 GAS 経由で開いた時点の最新データを取得（失敗時は保存データを表示）
             β1.2.1 カメラ時刻を「取得時 ○○ 現在」表示に変更、画像は常に最新を読込、
                    更新遅延はカメラ単位ではなく自動取得が止まっている時のみ表示
             β1.2.0 観測カードに気温・積雪深の24時間グラフを追加（ホバー/タップで値表示）
             β1.1.0 規制情報は規制発生時のみ表示（冬期閉鎖・予定は非表示）、ヘッダーに通行状況を表示
*/
(() => {
  'use strict';

  const APP_VERSION = 'β1.4.0';
  const DATA_URL = 'data/road_data.json';  // GitHub Actions が保存するデータ（予備）
  // GAS（Webアプリ）の URL。空なら保存データのみ表示
  const LIVE_API_URL = 'https://script.google.com/macros/s/AKfycbwQPaR-zAMw8aItaV8PR4BH9KEsiBSIFLrB_UzwH10UJqIvdB_pp3nd3ZT23Q7o6rsvVQ/exec';
  const LIVE_TIMEOUT_MS = 25 * 1000;        // GAS 応答の待ち時間
  const AUTO_REFRESH_MS = 5 * 60 * 1000;   // 画面の自動再読込（5分）
  const DATA_OLD_MIN = 30;                  // データが古いと警告する分数

  const $ = (id) => document.getElementById(id);
  let data = null;
  let imageBust = null;   // 手動更新時は現在時刻でキャッシュ回避
  let alertClosedKey = null;  // 閉じたときの規制内容（内容が変われば再表示）

  // ---------- ユーティリティ ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const minutesSince = (iso) => {
    if (!iso) return null;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? null : Math.max(0, Math.round((Date.now() - t) / 60000));
  };

  const agoText = (min) => {
    if (min == null) return '';
    if (min < 1) return 'たった今';
    if (min < 60) return `${min}分前`;
    const h = Math.floor(min / 60);
    return h < 48 ? `${h}時間${min % 60 ? (min % 60) + '分' : ''}前` : `${Math.floor(h / 24)}日前`;
  };

  const hhmm = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  const fmt = (v, unit, digits = 0) => (v == null ? '—' : `${Number(v).toFixed(digits)}${unit}`);

  const withBust = (url, stamp) => {
    if (!url) return url;
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}t=${encodeURIComponent(stamp)}`;
  };

  const toast = (msg, isError = false) => {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('error', isError);
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3500);
  };

  // ---------- データ取得 ----------
  // ① 保存データ（GitHub）を即表示 → ② GAS から最新を取得して差し替え
  async function load(manual = false) {
    const btn = $('reloadBtn');
    btn.classList.add('loading');
    btn.disabled = true;
    imageBust = manual ? Date.now() : null;
    try {
      if (!data || !LIVE_API_URL) {
        try {
          const saved = await fetchJson(`${DATA_URL}?t=${Date.now()}`);
          if (!data || !data.live || Date.parse(saved.updated_at) > Date.parse(data.updated_at)) {
            data = saved;
            render();
          }
        } catch (e) {
          console.error(e);
          if (!LIVE_API_URL) throw e;
        }
      }
      if (LIVE_API_URL) {
        setLiveState('loading');
        try {
          const live = await fetchJson(`${LIVE_API_URL}${manual ? '?refresh=1' : ''}`, LIVE_TIMEOUT_MS);
          if (live.error || !Array.isArray(live.stations)) throw new Error(live.error || '応答の形式が不正です');
          data = mergeLive(data, live);
          render();
          setLiveState('ok');
        } catch (e) {
          console.error(e);
          setLiveState('fail', e.message);
          if (!data) throw e;
          if (manual) toast('最新の取得に失敗しました。保存データを表示しています', true);
          return;
        }
      }
      if (manual) toast('最新の情報に更新しました');
    } catch (e) {
      toast(`データの読み込みに失敗しました（${e.message}）`, true);
      if (!data) {
        $('statusMain').textContent = 'データを読み込めません';
        $('statusSub').textContent = '時間をおいて再度お試しください';
      }
    } finally {
      btn.classList.remove('loading');
      btn.disabled = false;
    }
  }

  async function fetchJson(url, timeoutMs = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? '応答がありません（タイムアウト）' : e.message);
    } finally {
      clearTimeout(timer);
    }
  }

  // GAS で取れなかった地点・カメラは保存データで補う（「前回値」表示）
  function mergeLive(saved, live) {
    const fill = (liveList, savedList) => {
      const ids = new Set((liveList || []).map((x) => x.id));
      const extra = (savedList || []).filter((x) => !ids.has(x.id)).map((x) => ({ ...x, stale: true }));
      return [...(liveList || []), ...extra];
    };
    const out = { ...live };
    if (saved) {
      out.stations = fill(live.stations, saved.stations);
      out.cameras = fill(live.cameras, saved.cameras);
      if (live.michinoku_status?.status === 'unknown' && saved.michinoku_status) {
        out.michinoku_status = { ...saved.michinoku_status, stale: true };
      }
      if (!(live.regulations || []).length && (live.errors || []).some((e) => e.section === '規制一覧')) {
        out.regulations = saved.regulations || [];
      }
    }
    return out;
  }

  // ヘッダーの取得状態表示
  function setLiveState(state, msg = '') {
    const el = $('liveState');
    if (!el) return;
    el.hidden = false;
    el.className = `live-state ${state}`;
    el.textContent = { loading: '最新を取得中…', ok: '公式から取得', fail: '保存データ表示中' }[state] || '';
    el.title = state === 'fail' ? `最新の取得に失敗しました：${msg}` : '';
  }

  // ---------- 描画 ----------
  function render() {
    renderHeader();
    renderAlerts();
    renderStations();
    renderCameras();
    renderErrors();
  }

  function renderHeader() {
    $('updatedAt').textContent = data.updated_at_text || hhmm(data.updated_at);
    $('updatedAt').dateTime = data.updated_at || '';
    updateAgo();
    const src = data.source || {};
    if (src.url) $('srcLink').href = src.url;
    if (src.camera_list_url) $('camLink').href = src.camera_list_url;
    if (src.regulation_map_url) $('regLink').href = src.regulation_map_url;
  }

  function updateAgo() {
    if (!data) return;
    const min = minutesSince(data.updated_at);
    const el = $('updatedAgo');
    el.textContent = min == null ? '' : `（${agoText(min)}）`;
    el.classList.toggle('old', min != null && min > DATA_OLD_MIN);
    el.title = min != null && min > DATA_OLD_MIN ? 'データが古くなっています' : '';
    renderCamNotice();
  }

  function renderAlerts() {
    const st = data.michinoku_status || { status: 'unknown', label: '不明' };

    // ヘッダーの通行状況（常時表示）
    const rs = $('roadStatus');
    rs.className = `road-status ${st.status || 'unknown'}`;
    rs.textContent = {
      open: '● 通行止めなし',
      closed: '● 通行止め',
    }[st.status] || '● 状況不明';

    // 表示対象：冬期閉鎖と開始前（予定）を除いた、実施中の規制のみ
    const regs = (data.regulations || []).filter((r) => r.level !== 'seasonal' && !r.upcoming);
    const hasAlert = st.status === 'closed' || regs.length > 0;
    const key = JSON.stringify([st.status, regs.map((r) => r.id)]);
    if (alertClosedKey !== null && alertClosedKey !== key) alertClosedKey = null;
    showAlertPanel(hasAlert, key);
    if (!hasAlert) return;

    const banner = $('statusBanner');
    banner.className = `status-banner ${st.status || 'unknown'}`;
    const mainText = {
      open: 'みちのく有料道路：通行止めなし',
      closed: 'みちのく有料道路：通行止めあり',
    }[st.status] || `みちのく有料道路：${st.label || '状況不明'}`;
    $('statusMain').textContent = mainText;
    $('statusSub').textContent = [
      st.site_time ? `サイト発表 ${st.site_time} 現在` : '',
      st.stale ? '※取得失敗のため前回の情報' : '',
    ].filter(Boolean).join('　');

    const levelLabel = { closed: '通行止め', chain: 'チェーン規制', info: '規制' };
    const levelChip = { closed: 'danger', chain: 'warn', info: 'dim' };

    const items = regs.map((r) => `
        <li class="reg-item ${esc(r.level)}">
          <div class="reg-head">
            <span class="chip ${levelChip[r.level] || 'dim'}">${esc(levelLabel[r.level] || r.content)}</span>
            <span>${esc(r.route)}</span>
          </div>
          <div class="reg-sub">${esc(r.start_point)} ～ ${esc(r.end_point)}${r.length ? `（${esc(r.length)}）` : ''}</div>
          <div class="reg-sub">${esc(r.content)}${r.reason ? `／${esc(r.reason)}` : ''}　${esc(r.start_date)} ～ ${esc(r.end_date)}</div>
          ${r.remark ? `<div class="reg-remark">${esc(r.remark)}</div>` : ''}
        </li>`);
    $('regList').innerHTML = items.join('');
    $('regList').hidden = !items.length;

    const severe = st.status === 'closed' || regs.some((r) => r.level === 'closed' || r.level === 'chain');
    $('alertPanel').classList.toggle('has-closed', severe);
  }

  function stationById(id) {
    return (data.stations || []).find((s) => s.id === id);
  }

  // 気温による観測カードの色。0℃以下が対象で、基準点の間を補間して 0.1℃ ごとに連続的に変える
  //   最後の基準点（-12℃）より低い気温は同じ色
  const COLD_STOPS = [
    [0, [150, 222, 255]],     // 水色
    [-3, [58, 160, 236]],     // 青
    [-6, [20, 80, 192]],      // 濃い青
    [-9, [70, 44, 196]],      // 青紫
    [-12, [142, 30, 184]],    // 紫
  ];
  function coldColor(t) {
    if (t == null || t > 0) return null;
    const last = COLD_STOPS[COLD_STOPS.length - 1];
    const temp = Math.max(t, last[0]);
    const i = Math.max(1, COLD_STOPS.findIndex(([deg]) => temp >= deg));
    const [t0, c0] = COLD_STOPS[i - 1];
    const [t1, c1] = COLD_STOPS[i];
    const k = (t0 - temp) / (t0 - t1);
    const rgb = c0.map((v, n) => Math.round(v + (c1[n] - v) * k));
    // 背景の明るさ（WCAG 相対輝度）から、読みやすい文字色（濃色／白）を選ぶ
    const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    const bright = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.19;
    return { bg: `rgb(${rgb.join(',')})`, tone: bright ? 'light' : 'dark' };
  }

  function renderStations() {
    const list = data.stations || [];
    if (!list.length) {
      $('stationGrid').innerHTML = '<div class="skeleton">観測データがありません</div>';
      return;
    }
    $('stationGrid').innerHTML = list.map((s) => {
      const L = s.latest || {};
      const S = s.stats || {};
      const fields = s.fields || [];
      const t = L.temp_val;
      const cold = coldColor(t);
      const obsMin = minutesSince(L.time_iso);
      const rows = [];
      if (fields.includes('snow_depth')) rows.push(['積雪深', fmt(L.snow_depth_val, 'cm'), false]);
      if (fields.includes('snowfall')) {
        rows.push(['降雪(1h)', fmt(L.snowfall_val, 'cm'), (L.snowfall_val || 0) > 0]);
        rows.push(['降雪(3h)', fmt(S.snowfall_3h, 'cm'), (S.snowfall_3h || 0) > 0]);
        rows.push(['降雪(24h)', fmt(S.snowfall_24h, 'cm'), (S.snowfall_24h || 0) > 0]);
      }
      if (fields.includes('weather')) rows.push(['天気', L.weather || '—', false]);
      if (fields.includes('road_surface')) rows.push(['路面', L.road_surface || '—', !!L.road_surface && !/乾燥/.test(L.road_surface)]);

      const chips = [];
      if ((L.snowfall_val || 0) > 0) chips.push('<span class="chip warn">降雪中</span>');
      if (s.stale) chips.push('<span class="chip">前回値</span>');
      if (!L.time) chips.push('<span class="chip">欠測</span>');

      return `
        <article class="card station-card${s.stale ? ' stale' : ''}"${cold ? ` data-cold="${cold.tone}" style="--cold-bg:${cold.bg}"` : ''}>
          <div class="st-head">
            <div>
              <div class="st-name">${esc(s.name)}</div>
              <div class="st-area">${esc(s.area)}${s.observer ? '・' + esc(s.observer) : ''}</div>
            </div>
            <div>${chips.join(' ')}</div>
          </div>
          ${t == null
            ? '<div class="st-temp na">気温 —</div>'
            : `<div class="st-temp">${t.toFixed(1)}<span class="unit">℃</span></div>`}
          <dl class="metrics">
            ${rows.map(([k, v, hot]) => `<div><dt>${k}</dt><dd class="${hot ? 'hot' : ''}">${esc(v)}</dd></div>`).join('')}
          </dl>
          ${chartsHtml(s)}
          <div class="st-foot">
            <span>観測 ${esc(L.time || '—')}${obsMin != null ? `（${agoText(obsMin)}）` : ''}</span>
            <a href="${esc(s.url)}" target="_blank" rel="noopener">元データ</a>
          </div>
        </article>`;
    }).join('');
  }

  // ---------- 24時間グラフ（気温・積雪深を別々の小さな折れ線で表示） ----------
  // 縦横比は CSS で伸縮させるため viewBox 固定 + non-scaling-stroke。
  const VB_W = 100, VB_H = 40, PAD_Y = 3;

  function chartsHtml(s) {
    const fields = s.fields || [];
    // history は新しい順 → 古い順に並べ替え
    const hist = (s.history || []).slice().reverse();
    const pts = (key) => hist.map((r) => ({
      t: (r.time || '').slice(-5),          // "HH:MM"
      v: r[key + '_val'] ?? null,
    }));
    const out = [];
    if (fields.includes('temp')) {
      out.push(sparkHtml(pts('temp'), { key: 'temp', label: '気温', unit: '℃', digits: 1, zeroLine: true }));
    }
    if (fields.includes('snow_depth')) {
      out.push(sparkHtml(pts('snow_depth'), { key: 'snow', label: '積雪深', unit: 'cm', digits: 0, baseZero: true, area: true }));
    }
    return out.length ? `<div class="sparks">${out.join('')}</div>` : '';
  }

  function sparkHtml(points, o) {
    const vals = points.map((p) => p.v).filter((v) => v != null);
    const head = (extra) => `
      <div class="spark-head">
        <span class="spark-title"><i class="swatch ${o.key}" aria-hidden="true"></i>${o.label}<small>24h</small></span>
        <span class="spark-range">${extra}</span>
      </div>`;
    if (vals.length < 2) {
      return `<div class="spark">${head('')}<div class="spark-empty">データなし</div></div>`;
    }
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    let lo, hi;
    if (o.baseZero) {
      lo = 0;
      hi = Math.max(max * 1.15, 5);                // 0cm 続きでも潰れないよう最低5cm幅
    } else {
      const pad = Math.max((max - min) * 0.15, 0.5);
      lo = min - pad;
      hi = max + pad;
    }
    const n = points.length;
    const x = (i) => (n === 1 ? VB_W / 2 : (i / (n - 1)) * VB_W);
    const y = (v) => VB_H - PAD_Y - ((v - lo) / (hi - lo)) * (VB_H - PAD_Y * 2);

    // 欠測で線を途切れさせる
    const segs = [];
    let cur = [];
    points.forEach((p, i) => {
      if (p.v == null) { if (cur.length) segs.push(cur); cur = []; return; }
      cur.push([x(i), y(p.v)]);
    });
    if (cur.length) segs.push(cur);
    const line = segs.map((sg) => 'M' + sg.map(([a, b]) => `${a.toFixed(2)},${b.toFixed(2)}`).join('L')).join('');
    const area = o.area
      ? segs.filter((sg) => sg.length > 1).map((sg) =>
        `M${sg[0][0].toFixed(2)},${VB_H}` + sg.map(([a, b]) => `L${a.toFixed(2)},${b.toFixed(2)}`).join('') +
        `L${sg[sg.length - 1][0].toFixed(2)},${VB_H}Z`).join('')
      : '';
    const zero = o.zeroLine && lo < 0 && hi > 0
      ? `<line class="zero" x1="0" x2="${VB_W}" y1="${y(0).toFixed(2)}" y2="${y(0).toFixed(2)}" vector-effect="non-scaling-stroke"/>`
      : '';

    const f = (v) => `${Number(v).toFixed(o.digits)}${o.unit}`;
    const range = o.baseZero
      ? (max === min ? `変化なし ${f(max)}` : `最大 ${f(max)}`)
      : `最低 ${f(min)} / 最高 ${f(max)}`;
    // ホバー用データ（座標は % で持つ）
    const hover = points.map((p, i) => [p.t, p.v, +(x(i)).toFixed(2), p.v == null ? null : +((y(p.v) / VB_H) * 100).toFixed(2)]);
    const desc = `${o.label}の24時間推移。${points[0].t}から${points[n - 1].t}。${range}`;

    return `
      <div class="spark">
        ${head(range)}
        <div class="spark-plot ${o.key}" data-unit="${o.unit}" data-digits="${o.digits}" data-pts='${esc(JSON.stringify(hover))}'
             role="img" aria-label="${esc(desc)}">
          <svg viewBox="0 0 ${VB_W} ${VB_H}" preserveAspectRatio="none" aria-hidden="true">
            ${zero}
            ${area ? `<path class="area" d="${area}"/>` : ''}
            <path class="line" d="${line}" vector-effect="non-scaling-stroke"/>
          </svg>
          <span class="spark-cross" hidden></span>
          <span class="spark-dot" hidden></span>
          <span class="spark-tip" hidden></span>
        </div>
        <div class="spark-axis"><span>${esc(points[0].t)}</span>${zero ? '<span class="zero-note">点線＝0℃</span>' : ''}<span>${esc(points[n - 1].t)}</span></div>
      </div>`;
  }

  // ホバー / タップで十字線と値を表示
  function sparkPointer(e) {
    const plot = e.target.closest('.spark-plot');
    if (!plot) return;
    const pts = JSON.parse(plot.dataset.pts);
    const r = plot.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * 100;
    // 最も近い点（欠測は飛ばす）
    let best = null;
    pts.forEach((p) => { if (p[1] != null && (best == null || Math.abs(p[2] - px) < Math.abs(best[2] - px))) best = p; });
    if (!best) return;
    const [t, v, bx, by] = best;
    const cross = plot.querySelector('.spark-cross');
    const dot = plot.querySelector('.spark-dot');
    const tip = plot.querySelector('.spark-tip');
    cross.style.left = dot.style.left = `${bx}%`;
    dot.style.top = `${by}%`;
    tip.textContent = `${t}　${Number(v).toFixed(Number(plot.dataset.digits))}${plot.dataset.unit}`;
    tip.style.left = `${Math.min(Math.max(bx, 18), 82)}%`;
    cross.hidden = dot.hidden = tip.hidden = false;
  }
  function sparkLeave(e) {
    const plot = e.target.closest('.spark-plot');
    if (!plot) return;
    plot.querySelectorAll('.spark-cross,.spark-dot,.spark-tip').forEach((el) => { el.hidden = true; });
  }
  $('stationGrid').addEventListener('pointermove', sparkPointer);
  $('stationGrid').addEventListener('pointerdown', sparkPointer);
  $('stationGrid').addEventListener('pointerout', (e) => {
    if (!e.relatedTarget || !e.target.closest('.spark-plot')?.contains(e.relatedTarget)) sparkLeave(e);
  });

  // 画像URLは公式側で常に最新に差し替わるため、5分単位の値でキャッシュを回避して最新を読む
  function camImageUrl(c) {
    const stamp = imageBust || Math.floor(Date.now() / (5 * 60 * 1000));
    return withBust(c.image_url, stamp);
  }

  // 公式ページの「○○ 現在」（データ取得時点）を短く表示
  function camTimeText(c) {
    const t = c.captured_text ? c.captured_text.slice(5) : null;   // "MM/DD HH:MM"
    if (!t) return '時刻不明';
    return data && data.live ? `${t} 現在` : `取得時 ${t} 現在`;
  }

  // 自動取得が止まっているときだけ、カメラ欄に注意を出す
  function renderCamNotice() {
    const el = $('camNotice');
    if (!el || !data) return;
    const min = minutesSince(data.updated_at);
    const stopped = min != null && min > DATA_OLD_MIN;
    el.hidden = !stopped;
    if (stopped) {
      el.textContent = `更新遅延：データが${agoText(min).replace('前', '')}古くなっています。`
        + `画像は最新ですが、時刻と観測値は ${data.updated_at_text || ''} 時点のものです。`
        + '（「更新」ボタンで再取得できます）';
    }
  }

  function obsSummaryHtml(c) {
    const s = c.station ? stationById(c.station) : null;
    if (!s) return '';
    const L = s.latest || {};
    const t = L.temp_val;
    return `
      <div class="cam-obs">
        <span><span class="k">気温</span><span class="${t != null && t <= 0 ? 'freeze' : ''}">${fmt(t, '℃', 1)}</span></span>
        <span><span class="k">積雪</span>${fmt(L.snow_depth_val, 'cm')}</span>
        <span><span class="k">降雪1h</span>${fmt(L.snowfall_val, 'cm')}</span>
        <span><span class="k">24h</span>${fmt((s.stats || {}).snowfall_24h, 'cm')}</span>
      </div>
      <div class="cam-obs-src">参考観測：${esc(s.name)}（${esc(L.time || '—')}）</div>`;
  }

  function renderCameras() {
    const list = data.cameras || [];
    if (!list.length) {
      $('cameraGrid').innerHTML = '<div class="skeleton">カメラ情報がありません</div>';
      return;
    }
    $('cameraGrid').innerHTML = list.map((c, i) => {
      return `
        <article class="card camera-card${c.stale ? ' stale' : ''}">
          <button type="button" class="cam-thumb" data-cam="${i}" aria-label="${esc(c.name)} を拡大表示">
            <img src="${esc(camImageUrl(c))}" alt="${esc(c.name)} のライブカメラ画像" loading="lazy" decoding="async"
                 data-fallback="${esc(c.thumb_url || '')}" width="352" height="288">
            <span class="cam-time" title="公式ページの表示（データ取得時点）">${esc(camTimeText(c))}</span>
          </button>
          <div class="cam-info">
            <div class="cam-name">${esc(c.name)}${c.stale ? '<span class="chip">前回値</span>' : ''}</div>
            ${obsSummaryHtml(c)}
          </div>
        </article>`;
    }).join('');
    attachImageFallback($('cameraGrid'));
    renderCamNotice();
  }

  // 画像が読めない場合：サムネイル → 「画像取得不可」の順にフォールバック
  function attachImageFallback(root) {
    root.querySelectorAll('img[data-fallback]').forEach((img) => {
      img.addEventListener('error', function onErr() {
        const fb = img.dataset.fallback;
        if (fb && !img.dataset.usedFallback) {
          img.dataset.usedFallback = '1';
          img.src = withBust(fb, Date.now());
          return;
        }
        img.removeEventListener('error', onErr);
        img.style.visibility = 'hidden';
        const span = document.createElement('span');
        span.className = 'no-image';
        span.textContent = '画像を取得できません';
        img.parentElement.appendChild(span);
      });
    });
  }

  function renderErrors() {
    const errs = data.errors || [];
    const el = $('fetchErrors');
    el.hidden = !errs.length;
    el.textContent = errs.length
      ? `${data.live ? '今回の取得' : '前回の自動取得'}で ${errs.length} 件のエラー：` + errs.map((e) => `${e.section}（${e.message}）`).join('／')
      : '';
  }

  // ---------- アラートパネル（最小化・閉じる） ----------
  // hasAlert: 規制があるか / key: 現在の規制内容（閉じた後に内容が変われば再表示）
  function showAlertPanel(hasAlert, key) {
    const closedByUser = alertClosedKey !== null && alertClosedKey === key;
    $('alertPanel').hidden = !hasAlert || closedByUser;
    $('alertRestore').hidden = !(hasAlert && closedByUser);
    $('alertPanel').dataset.key = key;
  }

  $('alertPanel').querySelector('.panel-bar').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'min') {
      const p = $('alertPanel');
      p.classList.toggle('minimized');
      e.target.textContent = p.classList.contains('minimized') ? '□' : '–';
      e.target.title = e.target.ariaLabel = p.classList.contains('minimized') ? '元に戻す' : '最小化';
    } else if (act === 'close') {
      alertClosedKey = $('alertPanel').dataset.key || '';
      showAlertPanel(true, alertClosedKey);
    }
  });
  $('alertRestore').addEventListener('click', () => {
    alertClosedKey = null;
    showAlertPanel(true, $('alertPanel').dataset.key || '');
  });

  // ---------- 拡大ビューア（ドラッグ移動・最小化・閉じる） ----------
  const viewer = $('viewer');

  function openViewer(c) {
    $('viewerTitle').textContent = `${c.name}（ライブカメラ）`;
    $('viewerBody').innerHTML = `
      <img src="${esc(camImageUrl(c))}" alt="${esc(c.name)} のライブカメラ画像" data-fallback="${esc(c.thumb_url || '')}">
      <div class="meta">
        <span>画像は最新／${esc(camTimeText(c))}（公式表示）</span>
        <a href="${esc(c.page_url)}" target="_blank" rel="noopener">公式ページで見る</a>
      </div>
      ${obsSummaryHtml(c)}`;
    attachImageFallback($('viewerBody'));
    viewer.classList.remove('minimized');
    viewer.querySelector('[data-act="min"]').textContent = '–';
    viewer.hidden = false;
  }

  $('cameraGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cam]');
    if (btn && data) openViewer(data.cameras[Number(btn.dataset.cam)]);
  });

  viewer.querySelector('.win-btns').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') viewer.hidden = true;
    if (act === 'min') {
      viewer.classList.toggle('minimized');
      e.target.textContent = viewer.classList.contains('minimized') ? '□' : '–';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !viewer.hidden) viewer.hidden = true;
  });

  (function enableDrag() {
    const bar = $('viewerBar');
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.win-btns')) return;
      const r = viewer.getBoundingClientRect();
      viewer.classList.add('moved');
      viewer.style.left = `${r.left}px`;
      viewer.style.top = `${r.top}px`;
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      dragging = true;
      bar.setPointerCapture(e.pointerId);
    });
    bar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const w = viewer.offsetWidth;
      const x = Math.min(Math.max(ox + e.clientX - sx, 40 - w), window.innerWidth - 40);
      const y = Math.min(Math.max(oy + e.clientY - sy, 0), window.innerHeight - 40);
      viewer.style.left = `${x}px`;
      viewer.style.top = `${y}px`;
    });
    const end = () => { dragging = false; };
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  })();

  // ---------- 起動 ----------
  $('appVersion').textContent = APP_VERSION;
  $('footVersion').textContent = APP_VERSION;
  $('reloadBtn').addEventListener('click', () => load(true));
  setInterval(() => load(false), AUTO_REFRESH_MS);
  setInterval(updateAgo, 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && data && minutesSince(data.updated_at) > 5) load(false);
  });
  load(false);
})();
