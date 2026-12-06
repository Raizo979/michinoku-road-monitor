/*
  みちのく有料道路 状況モニター - 画面処理
  作成日 : 2026-12-06
  更新日 : 2026-12-06
  バージョン : β1.1.0
  変更履歴 : β1.1.0 規制情報は規制発生時のみ表示（冬期閉鎖・予定は非表示）、ヘッダーに通行状況を表示
*/
(() => {
  'use strict';

  const APP_VERSION = 'β1.1.0';
  const DATA_URL = 'data/road_data.json';
  const AUTO_REFRESH_MS = 5 * 60 * 1000;   // 画面の自動再読込（5分）
  const DATA_OLD_MIN = 90;                  // データが古いと警告する分数
  const CAM_OLD_MIN = 45;                   // カメラ画像が古いと警告する分数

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
  async function load(manual = false) {
    const btn = $('reloadBtn');
    btn.classList.add('loading');
    btn.disabled = true;
    try {
      const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
      imageBust = manual ? Date.now() : null;
      render();
      if (manual) toast('最新の情報に更新しました');
    } catch (e) {
      console.error(e);
      toast(`データの読み込みに失敗しました（${e.message}）`, true);
      if (!data) {
        $('statusMain').textContent = 'データを読み込めません';
        $('statusSub').textContent = 'data/road_data.json を確認してください';
      }
    } finally {
      btn.classList.remove('loading');
      btn.disabled = false;
    }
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
    el.title = min != null && min > DATA_OLD_MIN ? '自動取得が止まっている可能性があります' : '';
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
      const freeze = t != null && t <= 0;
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
      if (S.temp_min_24h != null) rows.push(['最低(24h)', fmt(S.temp_min_24h, '℃', 1), false]);
      if (S.temp_max_24h != null) rows.push(['最高(24h)', fmt(S.temp_max_24h, '℃', 1), false]);

      const chips = [];
      if (freeze) chips.push('<span class="chip cold">凍結注意</span>');
      if ((L.snowfall_val || 0) > 0) chips.push('<span class="chip warn">降雪中</span>');
      if (s.stale) chips.push('<span class="chip">前回値</span>');
      if (!L.time) chips.push('<span class="chip">欠測</span>');

      return `
        <article class="card station-card${s.stale ? ' stale' : ''}">
          <div class="st-head">
            <div>
              <div class="st-name">${esc(s.name)}</div>
              <div class="st-area">${esc(s.area)}${s.observer ? '・' + esc(s.observer) : ''}</div>
            </div>
            <div>${chips.join(' ')}</div>
          </div>
          ${t == null
            ? '<div class="st-temp na">気温 —</div>'
            : `<div class="st-temp${freeze ? ' freeze' : ''}">${t.toFixed(1)}<span class="unit">℃</span></div>`}
          <dl class="metrics">
            ${rows.map(([k, v, hot]) => `<div><dt>${k}</dt><dd class="${hot ? 'hot' : ''}">${esc(v)}</dd></div>`).join('')}
          </dl>
          <div class="st-foot">
            <span>観測 ${esc(L.time || '—')}${obsMin != null ? `（${agoText(obsMin)}）` : ''}</span>
            <a href="${esc(s.url)}" target="_blank" rel="noopener">元データ</a>
          </div>
        </article>`;
    }).join('');
  }

  function camImageUrl(c) {
    const stamp = imageBust || c.captured_at || data.updated_at || Date.now();
    return withBust(c.image_url, stamp);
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
      const min = minutesSince(c.captured_at);
      const old = min != null && min > CAM_OLD_MIN;
      return `
        <article class="card camera-card${c.stale ? ' stale' : ''}">
          <button type="button" class="cam-thumb" data-cam="${i}" aria-label="${esc(c.name)} を拡大表示">
            <img src="${esc(camImageUrl(c))}" alt="${esc(c.name)} のライブカメラ画像" loading="lazy" decoding="async"
                 data-fallback="${esc(c.thumb_url || '')}" width="352" height="288">
            <span class="cam-time${old ? ' old' : ''}">${esc(c.captured_text || '時刻不明')}${min != null ? `・${agoText(min)}` : ''}</span>
          </button>
          <div class="cam-info">
            <div class="cam-name">${esc(c.name)}${c.stale ? '<span class="chip">前回値</span>' : ''}${old ? '<span class="chip warn">更新遅延</span>' : ''}</div>
            ${obsSummaryHtml(c)}
          </div>
        </article>`;
    }).join('');
    attachImageFallback($('cameraGrid'));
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
      ? `前回の自動取得で ${errs.length} 件のエラー：` + errs.map((e) => `${e.section}（${e.message}）`).join('／')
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
    const min = minutesSince(c.captured_at);
    $('viewerBody').innerHTML = `
      <img src="${esc(camImageUrl(c))}" alt="${esc(c.name)} のライブカメラ画像" data-fallback="${esc(c.thumb_url || '')}">
      <div class="meta">
        <span>撮影 ${esc(c.captured_text || '時刻不明')}${min != null ? `（${agoText(min)}）` : ''}</span>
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
