/**
 * みちのく有料道路 状況モニター - リアルタイム取得用 GAS（Webアプリ）
 *
 * 作成日 : 2026-12-08
 * 更新日 : 2026-12-08
 * バージョン : β1.0.1
 * 変更履歴 : β1.0.1 特殊文字（U+2028等）をエスケープ表記に修正（貼り付け時の警告対策）
 *
 * 画面（GitHub Pages）から呼ばれたときに、青森みち情報から最新データを取得して
 * JSON で返す中継役。出力形式は scripts/fetch_road_info.py と同じ。
 *
 * ・公式サイトへの負荷を抑えるため、結果は CacheService で 5 分間使い回す
 * ・?refresh=1 でも、前回取得から 60 秒以内なら使い回す（連打対策）
 * ・12 リクエストを UrlFetchApp.fetchAll で並列取得（約 2〜4 秒）
 *
 * デプロイ：デプロイ → 新しいデプロイ → 種類「ウェブアプリ」
 *           実行ユーザー「自分」／アクセスできるユーザー「全員」
 */

var VERSION = 'β1.0.1';
var BASE = 'https://www.koutsu-aomori.com';
var CACHE_KEY = 'road_data_v1';
var CACHE_SEC = 300;      // 通常の使い回し時間（秒）
var MIN_REFRESH_SEC = 60; // 手動更新でも最低この間隔は空ける（秒）
var UA = 'Mozilla/5.0 (compatible; MichinokuRoadMonitor-GAS/1.0; personal dashboard)';

// 観測地点（積雪・気象）
var STATIONS = [
  { id: 'A23', name: 'みちのく管理事務所', area: '青森側（青森市大字滝沢）' },
  { id: 'E22', name: 'みちのくトンネル（七戸側）', area: '七戸側（七戸町字天間館）' },
  { id: 'E17', name: '七戸', area: '周辺（七戸町字倉越）' },
  { id: 'A01', name: '青森', area: '周辺（青森市・気象庁）' }
];

// カメラ（id は popca.cgi のパラメータ）と参考観測地点
var CAMERAS = [
  { id: 'CAM026', name: '滝沢', station: 'A23', thumb: 'https://aomori.cc/mobile/live/img/cam026.jpg' },
  { id: 'CAM024', name: '料金所（青森側）', station: 'A23', thumb: 'https://aomori.cc/mobile/live/img/cam024.jpg' },
  { id: 'CAM025', name: '料金所（七戸側）', station: 'E22', thumb: 'https://aomori.cc/mobile/live/img/cam025.jpg' },
  { id: 'CAM023', name: '新赤沢橋', station: null, thumb: 'https://aomori.cc/mobile/live/img/shinnakazawacam.jpg' },
  { id: 'CAM022', name: '大坪川橋', station: null, thumb: 'https://aomori.cc/mobile/live/img/ootsubokawabashicam.jpg' },
  { id: 'CAM021', name: '東天間トンネル（七戸側）', station: 'E22', thumb: 'https://aomori.cc/mobile/live/img/higashitenmacam.jpg' }
];

// 規制情報の抽出条件（キーワード一致 または 周辺範囲）
var REG_KEYWORDS = ['みちのく'];
var REG_BBOX = { latMin: 40.70, latMax: 40.86, lonMin: 140.84, lonMax: 141.15 };

// ---------------------------------------------------------------------------
// エントリポイント
// ---------------------------------------------------------------------------
function doGet(e) {
  var refresh = e && e.parameter && e.parameter.refresh === '1';
  var cache = CacheService.getScriptCache();
  var cached = cache.get(CACHE_KEY);

  if (cached) {
    var age = (Date.now() - Date.parse(JSON.parse(cached).updated_at)) / 1000;
    if (!refresh || age < MIN_REFRESH_SEC) return json_(cached);
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    // 待っている間に他の呼び出しが更新していればそれを返す
    var again = cache.get(CACHE_KEY);
    if (again && again !== cached) return json_(again);

    var data = buildData_();
    var text = JSON.stringify(data);
    if (data.stations.length || data.cameras.length) {
      try { cache.put(CACHE_KEY, text, CACHE_SEC); } catch (err) { /* サイズ超過時は保存しない */ }
    }
    return json_(text);
  } catch (err) {
    if (cached) return json_(cached);
    return json_(JSON.stringify({ error: String(err), version: VERSION }));
  } finally {
    try { lock.releaseLock(); } catch (err) { /* 取得できていなければ無視 */ }
  }
}

function json_(text) {
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

// エディタから実行して動作確認する用（ログに要約を出す）
function testFetch() {
  var d = buildData_();
  Logger.log('更新: %s / エラー: %s', d.updated_at_text, JSON.stringify(d.errors));
  Logger.log('通行: %s', d.michinoku_status.label);
  d.stations.forEach(function (s) { Logger.log('観測 %s %s %s', s.name, s.latest.time, s.latest.temp); });
  d.cameras.forEach(function (c) { Logger.log('カメラ %s %s', c.name, c.captured_text); });
  Logger.log('規制 %s 件 / JSON %s bytes', d.regulations.length, JSON.stringify(d).length);
}

// ---------------------------------------------------------------------------
// 取得と組み立て
// ---------------------------------------------------------------------------
function buildData_() {
  var now = new Date();
  var errors = [];
  var reqs = [];
  var opt = function (url) {
    return { url: url, muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': UA } };
  };

  reqs.push(opt(BASE + '/cgi-bin/index.cgi'));
  reqs.push(opt(BASE + '/tukodome_map/data/traffic_regulation.json5'));
  STATIONS.forEach(function (s) { reqs.push(opt(BASE + '/Road/yukijyoho.cgi/' + s.id)); });
  CAMERAS.forEach(function (c) { reqs.push(opt(BASE + '/cgi-bin/popca.cgi?' + c.id)); });

  var res = UrlFetchApp.fetchAll(reqs);
  var i = 0;
  var get = function (label, charset) {
    var r = res[i++];
    if (r.getResponseCode() !== 200) throw new Error(label + ': HTTP ' + r.getResponseCode());
    return r.getContentText(charset);
  };

  // 1. 規制信号
  var status;
  try {
    status = parseSignal_(get('規制信号', 'EUC-JP'));
  } catch (err) {
    errors.push({ section: '規制信号', message: String(err.message || err) });
    status = { status: 'unknown', label: '取得失敗', signals: [] };
  }

  // 2. 規制一覧
  var regulations = [];
  try {
    regulations = parseRegulations_(get('規制一覧', 'UTF-8'), now);
  } catch (err) {
    errors.push({ section: '規制一覧', message: String(err.message || err) });
  }

  // 3. 観測地点
  var stations = [];
  STATIONS.forEach(function (conf) {
    try {
      var st = parseStation_(get('観測:' + conf.name, 'Windows-31J'), conf);
      st.stale = false;
      stations.push(st);
    } catch (err) {
      errors.push({ section: '観測:' + conf.name, message: String(err.message || err) });
    }
  });

  // 4. カメラ
  var cameras = [];
  CAMERAS.forEach(function (conf) {
    try {
      var c = parseCamera_(get('カメラ:' + conf.name, 'EUC-JP'), conf);
      c.stale = false;
      cameras.push(c);
    } catch (err) {
      errors.push({ section: 'カメラ:' + conf.name, message: String(err.message || err) });
    }
  });

  return {
    version: VERSION,
    live: true,
    updated_at: isoJst_(now),
    updated_at_text: Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy/MM/dd HH:mm'),
    source: {
      name: '青森みち情報（青森県）',
      url: BASE + '/cgi-bin/index.cgi',
      camera_list_url: BASE + '/Road/livecamera.html',
      snow_list_url: BASE + '/Road/yukijyoho.html',
      regulation_map_url: BASE + '/tukodome_map/index.html?pLatitude=40.7985&pLongitude=140.9704&pZoom=11'
    },
    image_mode: 'direct',
    michinoku_status: status,
    regulations: regulations,
    notices: [],
    stations: stations,
    cameras: cameras,
    errors: errors
  };
}

// ---------------------------------------------------------------------------
// HTML の簡易解析（<tr> / <td> 単位で区切る。入れ子テーブルでも内側の行が取れる）
// ---------------------------------------------------------------------------
function rows_(html) {
  var body = html.replace(/<!--[\s\S]*?-->/g, '');
  var chunks = body.split(/<tr\b[^>]*>/i).slice(1);
  return chunks.map(function (chunk) {
    var cells = chunk.split(/<t[dh]\b[^>]*>/i).slice(1);
    return cells.map(function (c) {
      c = c.split(/<\/t[dh]>/i)[0];
      var imgs = [];
      c.replace(/<img\b[^>]*>/gi, function (tag) {
        var src = (tag.match(/src\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
        var alt = (tag.match(/alt\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
        imgs.push({ src: src, alt: alt });
        return tag;
      });
      var text = c.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
      return { text: decodeEntities_(text), imgs: imgs };
    });
  });
}

function decodeEntities_(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, function (_, n) {
      return String.fromCharCode(Number(n));
    });
}

function clean_(s) { return String(s || '').replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim(); }
function flat_(s) { return String(s || '').replace(/[\s\u3000]+/g, ''); }

function num_(s) {
  if (s == null) return null;
  var m = String(s).replace(/[－−]/g, '-').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

function isoJst_(d) {
  return Utilities.formatDate(d, 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ss") + '+09:00';
}

function toIso_(t) {
  var m = String(t || '').match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  var p = function (n) { return ('0' + n).slice(-2); };
  return m[1] + '-' + p(m[2]) + '-' + p(m[3]) + 'T' + p(m[4]) + ':' + m[5] + ':00+09:00';
}

// ---------------------------------------------------------------------------
// 積雪・気象（yukijyoho.cgi）
// ---------------------------------------------------------------------------
var HEADER_KEYS = { '観測時刻': 'time', '積雪量': 'snow_depth', '積雪': 'snow_depth', '降雪量': 'snowfall', '気温': 'temp', '天気': 'weather', '路面状況': 'road_surface' };
var NUMERIC_KEYS = { snow_depth: 1, snowfall: 1, temp: 1 };

function parseStation_(html, conf) {
  var rs = rows_(html);
  var hi = -1;
  for (var k = 0; k < rs.length; k++) {
    if (rs[k].some(function (c) { return flat_(c.text) === '観測時刻'; })) { hi = k; break; }
  }
  if (hi < 0) throw new Error('「観測時刻」ヘッダが見つかりません（構造変更の可能性）');

  var name = conf.name, observer = '';
  for (var j = hi - 1; j >= 0; j--) {
    if (rs[j].length >= 2) {
      var n0 = clean_(rs[j][0].text);
      if (n0 && n0 !== '-') name = n0;
      observer = clean_(rs[j][1].text);
      break;
    }
  }

  var keys = rs[hi].map(function (c) { var f = flat_(c.text); return HEADER_KEYS[f] || f; });
  var rows = [];
  rs.slice(hi + 1).forEach(function (tr) {
    if (tr.length !== keys.length) return;
    var row = {};
    keys.forEach(function (key, idx) {
      var v = clean_(tr[idx].text);
      if (key === 'time') {
        row.time = (v && v !== '-') ? v : null;
        row.time_iso = toIso_(v);
      } else {
        row[key] = (v && v !== '-') ? v : null;
        if (NUMERIC_KEYS[key]) row[key + '_val'] = num_(v);
      }
    });
    rows.push(row);
  });
  if (!rows.length) throw new Error('観測データ行が0件です');

  var vals = function (key, n) {
    return rows.slice(0, n || rows.length).map(function (r) { return r[key + '_val']; })
      .filter(function (v) { return v != null; });
  };
  var sum = function (a) { return Math.round(a.reduce(function (x, y) { return x + y; }, 0) * 10) / 10; };
  var sf3 = vals('snowfall', 3), sf24 = vals('snowfall'), temps = vals('temp'), depths = vals('snow_depth');

  return {
    id: conf.id,
    name: name,
    area: conf.area,
    observer: observer,
    url: BASE + '/Road/yukijyoho.cgi/' + conf.id,
    fields: keys.filter(function (x) { return x !== 'time'; }),
    latest: rows[0],
    stats: {
      snowfall_3h: sf3.length ? sum(sf3) : null,
      snowfall_24h: sf24.length ? sum(sf24) : null,
      temp_min_24h: temps.length ? Math.min.apply(null, temps) : null,
      temp_max_24h: temps.length ? Math.max.apply(null, temps) : null,
      snow_depth_change_24h: depths.length >= 2 ? Math.round((depths[0] - depths[depths.length - 1]) * 10) / 10 : null
    },
    history: rows.slice(0, 24)
  };
}

// ---------------------------------------------------------------------------
// カメラ（popca.cgi）
// ---------------------------------------------------------------------------
function parseCamera_(html, conf) {
  var page = BASE + '/cgi-bin/popca.cgi?' + conf.id;
  var m = html.match(/<img[^>]+src=['"]([^'"]*camera\/[^'"]+)['"]/i);
  if (!m) throw new Error(conf.id + ': カメラ画像のパスが見つかりません');
  var path = decodeEntities_(m[1]).replace(/^(\.\.\/)+/, '/').replace(/^\.\//, '/cgi-bin/');
  var imgUrl = /^https?:/i.test(path) ? path : BASE + (path.charAt(0) === '/' ? '' : '/') + path;

  var capturedIso = null, capturedText = null;
  var t = html.match(/(\d{4})年(\d{1,2})月(\d{1,2})日[^\d]{0,20}?(\d{1,2})\s*[：:]\s*(\d{2})/);
  if (t) {
    var p = function (n) { return ('0' + n).slice(-2); };
    capturedIso = t[1] + '-' + p(t[2]) + '-' + p(t[3]) + 'T' + p(t[4]) + ':' + t[5] + ':00+09:00';
    capturedText = t[1] + '/' + p(t[2]) + '/' + p(t[3]) + ' ' + p(t[4]) + ':' + t[5];
  }
  return {
    id: conf.id,
    name: conf.name,
    station: conf.station,
    page_url: page,
    image_url: imgUrl,
    image_source: imgUrl.split('?')[0],
    thumb_url: conf.thumb,
    captured_at: capturedIso,
    captured_text: capturedText
  };
}

// ---------------------------------------------------------------------------
// 規制信号（トップページ）
// ---------------------------------------------------------------------------
function parseSignal_(html) {
  var siteTime = (html.match(/(\d{1,2}月\d{1,2}日\d{1,2}時\d{1,2}分)\s*現在/) || [])[1] || null;
  var rs = rows_(html);
  for (var k = 0; k < rs.length - 1; k++) {
    var heads = rs[k].map(function (c) { return flat_(c.text); });
    if (!heads.some(function (h) { return h.indexOf('みちのく') >= 0 && h.indexOf('有料道路') >= 0; })) continue;
    var next = rs[k + 1];
    var signals = heads.map(function (h, idx) {
      var img = (next[idx] && next[idx].imgs[0]) || { src: '', alt: '' };
      return {
        name: h.replace(/\(/g, '（').replace(/\)/g, '）'),
        label: img.alt || '不明',
        closed: img.src.indexOf('tomare') >= 0 || img.alt.indexOf('あり') >= 0,
        is_michinoku: h.indexOf('みちのく') >= 0
      };
    });
    var mich = signals.filter(function (s) { return s.is_michinoku; })[0];
    if (!mich) break;
    return {
      status: mich.closed ? 'closed' : 'open',
      label: mich.label,
      site_time: siteTime,
      signals: signals,
      url: BASE + '/cgi-bin/index.cgi'
    };
  }
  throw new Error('トップページの規制信号表が見つかりません');
}

// ---------------------------------------------------------------------------
// 規制一覧（JSON5）
// ---------------------------------------------------------------------------
function parseRegulations_(text, now) {
  var items = json5Parse_(text.replace(/^\ufeff/, ''));
  if (!Array.isArray(items)) throw new Error('traffic_regulation.json5 が配列ではありません');
  var out = [];
  items.forEach(function (it) {
    if (!it || typeof it !== 'object') return;
    var txt = ['route', 'start_point', 'end_point', 'remark', 'reason'].map(function (k) { return String(it[k] || ''); }).join(' ');
    var kw = REG_KEYWORDS.some(function (k) { return txt.indexOf(k) >= 0; });
    var pt = it.point || [];
    var inBox = pt.length === 2 && typeof pt[0] === 'number' && typeof pt[1] === 'number' &&
      pt[0] >= REG_BBOX.latMin && pt[0] <= REG_BBOX.latMax && pt[1] >= REG_BBOX.lonMin && pt[1] <= REG_BBOX.lonMax;
    if (!kw && !inBox) return;

    var content = String(it.content || ''), reason = String(it.reason || '');
    var level = reason.indexOf('冬期閉鎖') >= 0 ? 'seasonal'
      : content.indexOf('通行止') >= 0 ? 'closed'
        : (content + reason).indexOf('チェーン') >= 0 ? 'chain' : 'info';
    var start = jpDate_(it.start_date), end = jpDate_(it.end_date);
    if (end && end < now) return; // 終了済み
    out.push({
      id: it.id, route: it.route || '', start_point: it.start_point || '', end_point: it.end_point || '',
      length: it.extention || '', start_date: it.start_date || '', end_date: it.end_date || '',
      content: content, reason: reason, remark: it.remark || '', level: level,
      upcoming: !!(start && start > now), match: kw ? 'keyword' : 'area'
    });
  });
  var order = { closed: 0, chain: 1, info: 2, seasonal: 3 };
  out.sort(function (a, b) { return (a.upcoming - b.upcoming) || (order[a.level] - order[b.level]); });
  return out;
}

function jpDate_(s) {
  var m = String(s || '').match(/(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  var p = function (n) { return ('0' + (n || 0)).slice(-2); };
  return new Date(m[1] + '-' + p(m[2]) + '-' + p(m[3]) + 'T' + p(m[4]) + ':' + p(m[5]) + ':00+09:00');
}

// 最小限の JSON5 パーサー（キー無引用・単引用符・末尾カンマ・コメント対応）
function json5Parse_(s) {
  var i = 0;
  function ws() {
    for (;;) {
      var c = s.charAt(i);
      if (c && ' \t\r\n\u00a0\ufeff\u2028\u2029'.indexOf(c) >= 0) { i++; continue; }
      if (s.substr(i, 2) === '//') { var j = s.indexOf('\n', i); i = j < 0 ? s.length : j + 1; continue; }
      if (s.substr(i, 2) === '/*') { var k = s.indexOf('*/', i + 2); i = k < 0 ? s.length : k + 2; continue; }
      break;
    }
  }
  function str() {
    var q = s.charAt(i++), out = '';
    for (;;) {
      if (i >= s.length) throw new Error('JSON5: 文字列が閉じていません');
      var c = s.charAt(i);
      if (c === q) { i++; return out; }
      if (c === '\\') {
        var n = s.charAt(i + 1);
        if (n === 'u') { out += String.fromCharCode(parseInt(s.substr(i + 2, 4), 16)); i += 6; continue; }
        if (n === 'x') { out += String.fromCharCode(parseInt(s.substr(i + 2, 2), 16)); i += 4; continue; }
        if (n === '\r' && s.charAt(i + 2) === '\n') { i += 3; continue; }
        if (n === '\n' || n === '\r') { i += 2; continue; }
        out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' })[n] || n;
        i += 2;
        continue;
      }
      out += c;
      i++;
    }
  }
  function val() {
    ws();
    var c = s.charAt(i);
    if (c === '{') {
      i++;
      var o = {};
      for (;;) {
        ws();
        if (s.charAt(i) === '}') { i++; return o; }
        var key;
        if (s.charAt(i) === '"' || s.charAt(i) === "'") key = str();
        else {
          var km = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(s.slice(i, i + 64));
          if (!km) throw new Error('JSON5: 不正なキー (pos ' + i + ')');
          key = km[0];
          i += key.length;
        }
        ws();
        if (s.charAt(i++) !== ':') throw new Error('JSON5: ":" がありません (pos ' + i + ')');
        o[key] = val();
        ws();
        if (s.charAt(i) === ',') i++;
      }
    }
    if (c === '[') {
      i++;
      var a = [];
      for (;;) {
        ws();
        if (s.charAt(i) === ']') { i++; return a; }
        a.push(val());
        ws();
        if (s.charAt(i) === ',') i++;
      }
    }
    if (c === '"' || c === "'") return str();
    var nm = /^[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|Infinity|NaN)/.exec(s.slice(i, i + 64));
    if (nm) { i += nm[0].length; return Number(nm[0]); }
    var wm = /^(true|false|null)/.exec(s.slice(i, i + 5));
    if (wm) { i += wm[0].length; return { 'true': true, 'false': false, 'null': null }[wm[0]]; }
    throw new Error('JSON5: 不正な値 (pos ' + i + ')');
  }
  var v = val();
  ws();
  if (i !== s.length) throw new Error('JSON5: 余分な文字 (pos ' + i + ')');
  return v;
}
