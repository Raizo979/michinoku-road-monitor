# -*- coding: utf-8 -*-
"""
みちのく有料道路 状況モニター - データ取得スクリプト

作成日 : 2026-12-06
更新日 : 2026-12-08
バージョン : β1.0.2
変更履歴 : β1.0.2 特殊文字（U+2028等）をエスケープ表記に修正
           β1.0.1 観測地点から道の駅しちのへを削除

青森みち情報（https://www.koutsu-aomori.com/）から、みちのく有料道路と
その周辺の積雪・気象データ、ライブカメラ画像、通行規制情報を取得し、
data/road_data.json に出力する。

・外部ライブラリ不要（Python 3.9+ 標準ライブラリのみ）
・リクエスト間隔を空け、User-Agent を明示してサーバー負荷に配慮
・取得失敗時は前回データを維持（stale フラグ付き）し、例外で落ちない

調査で確認したデータ取得元（2026-12-06 時点）:
  積雪情報   /Road/yukijyoho.cgi/<地点ID>   Shift_JIS / HTML テーブル（24時間分）
  道の駅     /Road/yukijyoho3.cgi/<番号>    Shift_JIS / 天気・気温・積雪・路面状況
  カメラ一覧 /Road/livecamera.html          Shift_JIS / wopenNN() → popca.cgi?CAMxxx
  カメラ詳細 /cgi-bin/popca.cgi?CAMxxx      EUC-JP   / 撮影時刻 + ../camera/CAMxxx.jpg
  規制信号   /cgi-bin/index.cgi             EUC-JP   / 信号画像の alt（通行止めなし/あり）
  規制一覧   /tukodome_map/data/traffic_regulation.json5  JSON5（キー無引用・単引用符）
  お知らせ   /Road/marquee.html             EUC-JP
"""

from __future__ import annotations

import json
import logging
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from html import unescape
from html.parser import HTMLParser
from pathlib import Path

VERSION = "β1.0.2"

# ---------------------------------------------------------------------------
# 設定
# ---------------------------------------------------------------------------
BASE = "https://www.koutsu-aomori.com"
USER_AGENT = (
    "Mozilla/5.0 (compatible; MichinokuRoadMonitor/1.0; "
    "personal dashboard; 30min interval)"
)
REQUEST_INTERVAL = 2.0   # リクエスト間隔（秒）
TIMEOUT = 20             # タイムアウト（秒）
RETRY = 2                # 失敗時の再試行回数

JST = timezone(timedelta(hours=9))

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
OUT_FILE = DATA_DIR / "road_data.json"
IMG_DIR = DATA_DIR / "images"

# 環境変数 FORCE_DOWNLOAD_IMAGES=1 で画像を常にダウンロード保存する
FORCE_DOWNLOAD = os.environ.get("FORCE_DOWNLOAD_IMAGES", "") == "1"

# 観測地点（積雪・気象）
STATIONS = [
    {"id": "A23", "name": "みちのく管理事務所", "area": "青森側（青森市大字滝沢）",
     "url": f"{BASE}/Road/yukijyoho.cgi/A23"},
    {"id": "E22", "name": "みちのくトンネル（七戸側）", "area": "七戸側（七戸町字天間館）",
     "url": f"{BASE}/Road/yukijyoho.cgi/E22"},
    {"id": "E17", "name": "七戸", "area": "周辺（七戸町字倉越）",
     "url": f"{BASE}/Road/yukijyoho.cgi/E17"},
    {"id": "A01", "name": "青森", "area": "周辺（青森市・気象庁）",
     "url": f"{BASE}/Road/yukijyoho.cgi/A01"},
    # β1.0.1 道の駅しちのへ（yukijyoho3.cgi/21）は不要のため削除
]

# カメラと参考観測地点の対応（未設定のカメラは観測値を表示しない）
CAMERA_STATION = {
    "CAM026": "A23",  # 滝沢
    "CAM024": "A23",  # 料金所（青森側）
    "CAM025": "E22",  # 料金所（七戸側）
    "CAM021": "E22",  # 東天間トンネル（七戸側）
}

# livecamera.html が解析できなかった場合の固定リスト（調査時点の内容）
CAMERAS_FALLBACK = [
    {"id": "CAM026", "name": "滝沢", "thumb": "https://aomori.cc/mobile/live/img/cam026.jpg"},
    {"id": "CAM024", "name": "料金所（青森側）", "thumb": "https://aomori.cc/mobile/live/img/cam024.jpg"},
    {"id": "CAM025", "name": "料金所（七戸側）", "thumb": "https://aomori.cc/mobile/live/img/cam025.jpg"},
    {"id": "CAM023", "name": "新赤沢橋", "thumb": "https://aomori.cc/mobile/live/img/shinnakazawacam.jpg"},
    {"id": "CAM022", "name": "大坪川橋", "thumb": "https://aomori.cc/mobile/live/img/ootsubokawabashicam.jpg"},
    {"id": "CAM021", "name": "東天間トンネル（七戸側）", "thumb": "https://aomori.cc/mobile/live/img/higashitenmacam.jpg"},
]

# 規制情報の抽出条件：キーワード一致 または みちのく有料道路周辺の範囲内
REG_KEYWORDS = ["みちのく"]
REG_BBOX = {"lat_min": 40.70, "lat_max": 40.86, "lon_min": 140.84, "lon_max": 141.15}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    stream=sys.stderr,
)
log = logging.getLogger("fetch_road_info")


class ParseError(Exception):
    """HTML 構造が想定と異なる場合の例外"""


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------
_last_request = 0.0


def _throttle() -> None:
    global _last_request
    wait = REQUEST_INTERVAL - (time.monotonic() - _last_request)
    if wait > 0:
        time.sleep(wait)
    _last_request = time.monotonic()


def http_get(url: str, referer: str | None = None, method: str = "GET") -> tuple[bytes, str]:
    """GET して (本文, Content-Type) を返す。失敗時は再試行後に例外。"""
    headers = {"User-Agent": USER_AGENT, "Accept-Language": "ja,en;q=0.5"}
    if referer:
        headers["Referer"] = referer
    last_err: Exception | None = None
    for attempt in range(RETRY + 1):
        _throttle()
        try:
            req = urllib.request.Request(url, headers=headers, method=method)
            with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
                return res.read(), res.headers.get("Content-Type", "")
        except urllib.error.HTTPError as e:
            last_err = e
            if 400 <= e.code < 500:  # クライアントエラーは再試行しない
                break
        except Exception as e:  # noqa: BLE001  通信系はすべて再試行対象
            last_err = e
        if attempt < RETRY:
            time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"取得失敗: {url} ({last_err})")


def decode(body: bytes, content_type: str = "") -> str:
    """HTTP ヘッダ → meta タグの順で文字コードを判定してデコード"""
    m = re.search(r"charset=([\w-]+)", content_type, re.I)
    charset = m.group(1) if m else None
    if not charset:
        m = re.search(rb"charset=[\"']?([\w-]+)", body[:3000], re.I)
        charset = m.group(1).decode("ascii") if m else "cp932"
    charset = charset.lower()
    if charset in ("shift_jis", "shift-jis", "sjis", "x-sjis", "ms932", "windows-31j"):
        charset = "cp932"
    elif charset in ("euc-jp", "eucjp", "x-euc-jp"):
        charset = "euc_jp"
    try:
        return body.decode(charset, errors="replace")
    except LookupError:
        return body.decode("cp932", errors="replace")


def fetch_text(url: str) -> str:
    body, ctype = http_get(url)
    return decode(body, ctype)


# ---------------------------------------------------------------------------
# HTML テーブル解析
# ---------------------------------------------------------------------------
class TableParser(HTMLParser):
    """全 <table> を [行][セル] として取り出す（入れ子テーブル対応）。
    セルは {"text": str, "imgs": [{"src","alt"}], "links": [str]}"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.tables: list[list[list[dict]]] = []
        self._tstack: list[list[list[dict]]] = []
        self._cstack: list[dict | None] = []

    @property
    def _cell(self) -> dict | None:
        return self._cstack[-1] if self._cstack else None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "table":
            t: list[list[dict]] = []
            self.tables.append(t)
            self._tstack.append(t)
            self._cstack.append(None)
        elif tag == "tr" and self._tstack:
            self._tstack[-1].append([])
            if self._cstack:
                self._cstack[-1] = None
        elif tag in ("td", "th") and self._tstack:
            tbl = self._tstack[-1]
            if not tbl:
                tbl.append([])
            cell = {"text": "", "imgs": [], "links": []}
            tbl[-1].append(cell)
            self._cstack[-1] = cell
        elif tag == "br" and self._cell is not None:
            self._cell["text"] += "\n"
        elif tag == "img" and self._cell is not None:
            self._cell["imgs"].append({"src": a.get("src") or "", "alt": a.get("alt") or ""})
        elif tag == "a" and self._cell is not None and a.get("href"):
            self._cell["links"].append(a["href"])

    def handle_endtag(self, tag):
        if tag == "table" and self._tstack:
            self._tstack.pop()
            self._cstack.pop()
        elif tag in ("td", "th") and self._cstack:
            self._cstack[-1] = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell["text"] += data


def parse_tables(html_text: str) -> list[list[list[dict]]]:
    p = TableParser()
    p.feed(html_text)
    p.close()
    return p.tables


def clean(s: str) -> str:
    return re.sub(r"\s+", " ", unescape(s).replace("\u3000", " ")).strip()


def flat(s: str) -> str:
    """改行・空白を除去した比較用文字列"""
    return re.sub(r"\s+", "", s.replace("\u3000", ""))


def num(s: str | None) -> float | None:
    if s is None:
        return None
    m = re.search(r"-?\d+(?:\.\d+)?", s.replace("－", "-").replace("−", "-"))
    return float(m.group()) if m else None


# ---------------------------------------------------------------------------
# 積雪・気象（yukijyoho.cgi / yukijyoho3.cgi）
# ---------------------------------------------------------------------------
HEADER_KEYS = {
    "観測時刻": "time",
    "積雪量": "snow_depth",
    "積雪": "snow_depth",
    "降雪量": "snowfall",
    "気温": "temp",
    "天気": "weather",
    "路面状況": "road_surface",
}
NUMERIC_KEYS = {"snow_depth", "snowfall", "temp"}


def to_iso(t: str) -> str | None:
    m = re.search(r"(\d{4})/(\d{1,2})/(\d{1,2})\s+(\d{1,2}):(\d{2})", t or "")
    if not m:
        return None
    y, mo, d, h, mi = map(int, m.groups())
    return datetime(y, mo, d, h, mi, tzinfo=JST).isoformat()


def parse_station(html_text: str, conf: dict) -> dict:
    tables = parse_tables(html_text)
    data_tbl = None
    for t in tables:
        if t and t[0] and any(flat(c["text"]) == "観測時刻" for c in t[0]):
            data_tbl = t
            break
    if data_tbl is None:
        raise ParseError("「観測時刻」ヘッダを持つ表が見つかりません（構造変更の可能性）")

    # 地点名・観測者（データ表の直前の表、1行目）
    name, observer = conf["name"], ""
    idx = tables.index(data_tbl)
    if idx > 0 and tables[idx - 1] and len(tables[idx - 1][0]) >= 2:
        n0 = clean(tables[idx - 1][0][0]["text"])
        if n0 and n0 != "-":
            name = n0
        observer = clean(tables[idx - 1][0][1]["text"])

    keys = [HEADER_KEYS.get(flat(c["text"]), flat(c["text"])) for c in data_tbl[0]]
    rows = []
    for tr in data_tbl[1:]:
        if len(tr) != len(keys):
            continue
        raw = {k: clean(c["text"]) for k, c in zip(keys, tr)}
        t_raw = raw.get("time") or ""
        row = {"time": t_raw if t_raw not in ("", "-") else None, "time_iso": to_iso(t_raw)}
        for k, v in raw.items():
            if k == "time":
                continue
            row[k] = v if v not in ("", "-") else None
            if k in NUMERIC_KEYS:
                row[k + "_val"] = num(v)
        rows.append(row)

    if not rows:
        raise ParseError("観測データ行が0件です")

    def vals(key, n=None):
        src = rows if n is None else rows[:n]
        return [r.get(key + "_val") for r in src if r.get(key + "_val") is not None]

    sf3, sf24 = vals("snowfall", 3), vals("snowfall")
    temps = vals("temp")
    depths = vals("snow_depth")
    stats = {
        "snowfall_3h": round(sum(sf3), 1) if sf3 else None,
        "snowfall_24h": round(sum(sf24), 1) if sf24 else None,
        "temp_min_24h": min(temps) if temps else None,
        "temp_max_24h": max(temps) if temps else None,
        "snow_depth_change_24h": round(depths[0] - depths[-1], 1) if len(depths) >= 2 else None,
    }
    return {
        "id": conf["id"],
        "name": name,
        "area": conf["area"],
        "observer": observer,
        "url": conf["url"],
        "fields": [k for k in keys if k != "time"],
        "latest": rows[0],
        "stats": stats,
        "history": rows[:24],
    }


# ---------------------------------------------------------------------------
# ライブカメラ
# ---------------------------------------------------------------------------
def list_cameras() -> list[dict]:
    """livecamera.html から「みちのく有料道路」のカメラを抽出"""
    url = f"{BASE}/Road/livecamera.html"
    html_text = fetch_text(url)
    funcs = dict(re.findall(
        r"function\s+(wopen\d+)\s*\(\)\s*\{\s*window\.open\(\s*\"([^\"]+)\"", html_text))
    cams, seen = [], set()
    for t in parse_tables(html_text):
        for tr in t:
            for c in tr:
                if "みちのく有料道路" not in flat(c["text"]):
                    continue
                fn = None
                for href in c["links"]:
                    m = re.search(r"(wopen\d+)", href)
                    if m:
                        fn = m.group(1)
                        break
                target = funcs.get(fn or "", "")
                m = re.search(r"popca\.cgi\?(CAM\d+)", target)
                if not m or m.group(1) in seen:
                    continue
                cam_id = m.group(1)
                seen.add(cam_id)
                lines = [clean(x) for x in c["text"].split("\n") if clean(x)]
                name = "".join(l for l in lines if l != "みちのく有料道路") or cam_id
                thumb = c["imgs"][0]["src"] if c["imgs"] else ""
                cams.append({"id": cam_id, "name": name, "thumb": thumb})
    if not cams:
        raise ParseError("livecamera.html からカメラを抽出できませんでした")
    return cams


def parse_camera(cam: dict) -> dict:
    page = f"{BASE}/cgi-bin/popca.cgi?{cam['id']}"
    html_text = fetch_text(page)
    m = re.search(r"<img[^>]+src=['\"]([^'\"]*camera/[^'\"]+)['\"]", html_text, re.I)
    if not m:
        raise ParseError(f"{cam['id']}: カメラ画像のパスが見つかりません")
    img_url = urllib.parse.urljoin(page, unescape(m.group(1)))
    base_url = img_url.split("?")[0]

    captured_iso, captured_text = None, None
    t = re.search(r"(\d{4})年(\d{1,2})月(\d{1,2})日\D{0,20}?(\d{1,2})\s*[：:]\s*(\d{2})", html_text)
    if t:
        y, mo, d, h, mi = map(int, t.groups())
        dt = datetime(y, mo, d, h, mi, tzinfo=JST)
        captured_iso = dt.isoformat()
        captured_text = dt.strftime("%Y/%m/%d %H:%M")

    return {
        "id": cam["id"],
        "name": cam["name"],
        "station": CAMERA_STATION.get(cam["id"]),
        "page_url": page,
        "image_url": img_url,          # サイトが付けている撮影時刻クエリ付き
        "image_source": base_url,
        "thumb_url": cam.get("thumb") or None,
        "captured_at": captured_iso,
        "captured_text": captured_text,
    }


def hotlink_allowed(image_url: str) -> bool:
    """外部 Referer 付きで画像が取得できるか確認（不可ならダウンロード方式へ）"""
    try:
        _, ctype = http_get(image_url, referer="https://example.github.io/", method="HEAD")
        return ctype.lower().startswith("image/")
    except Exception as e:  # noqa: BLE001
        log.warning("直リンク確認に失敗: %s", e)
        return "HTTP Error 40" not in str(e)  # 4xx のみ「直リンク不可」と判定


def download_image(cam: dict) -> None:
    body, ctype = http_get(cam["image_source"], referer=f"{BASE}/Road/livecamera.html")
    if not ctype.lower().startswith("image/"):
        raise ParseError(f"{cam['id']}: 画像ではない応答 ({ctype})")
    IMG_DIR.mkdir(parents=True, exist_ok=True)
    path = IMG_DIR / f"{cam['id']}.jpg"
    path.write_bytes(body)
    cam["image_url"] = f"data/images/{cam['id']}.jpg"


# ---------------------------------------------------------------------------
# 規制情報
# ---------------------------------------------------------------------------
def parse_signal_status() -> dict:
    """トップページの規制信号（国道/県道/八甲田/みちのく有料道路）"""
    html_text = fetch_text(f"{BASE}/cgi-bin/index.cgi")
    site_time = None
    m = re.search(r"(\d{1,2}月\d{1,2}日\d{1,2}時\d{1,2}分)\s*現在", html_text)
    if m:
        site_time = m.group(1)

    for t in parse_tables(html_text):
        for i, tr in enumerate(t[:-1]):
            heads = [flat(c["text"]) for c in tr]
            if not any("みちのく" in h and "有料道路" in h for h in heads):
                continue
            nxt = t[i + 1]
            signals = []
            for h, c in zip(heads, nxt):
                alt = c["imgs"][0]["alt"] if c["imgs"] else ""
                src = c["imgs"][0]["src"] if c["imgs"] else ""
                closed = ("tomare" in src) or ("あり" in alt)
                signals.append({"name": h.replace("(", "（").replace(")", "）"),
                                "label": alt or "不明", "closed": closed,
                                "is_michinoku": "みちのく" in h})
            mich = next((s for s in signals if s["is_michinoku"]), None)
            if mich is None:
                break
            return {
                "status": "closed" if mich["closed"] else "open",
                "label": mich["label"],
                "site_time": site_time,
                "signals": signals,
                "url": f"{BASE}/cgi-bin/index.cgi",
            }
    raise ParseError("トップページの規制信号表が見つかりません")


class Json5:
    """traffic_regulation.json5 用の最小 JSON5 パーサー"""

    _num = re.compile(r"[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|Infinity|NaN)")
    _ident = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")

    def __init__(self, text: str) -> None:
        self.s, self.i = text, 0

    @classmethod
    def loads(cls, text: str):
        p = cls(text)
        v = p.value()
        p.ws()
        if p.i != len(p.s):
            raise ParseError(f"JSON5: 余分な文字 (pos {p.i})")
        return v

    def ws(self) -> None:
        s = self.s
        while self.i < len(s):
            c = s[self.i]
            if c in " \t\r\n\ufeff\u00a0\u2028\u2029":
                self.i += 1
            elif s.startswith("//", self.i):
                j = s.find("\n", self.i)
                self.i = len(s) if j < 0 else j + 1
            elif s.startswith("/*", self.i):
                j = s.find("*/", self.i + 2)
                self.i = len(s) if j < 0 else j + 2
            else:
                break

    def value(self):
        self.ws()
        if self.i >= len(self.s):
            raise ParseError("JSON5: 予期しない終端")
        c = self.s[self.i]
        if c == "{":
            return self.obj()
        if c == "[":
            return self.arr()
        if c in "\"'":
            return self.string()
        m = self._num.match(self.s, self.i)
        if m:
            self.i = m.end()
            t = m.group()
            if "Infinity" in t or "NaN" in t:
                return float(t)
            if t.lower().lstrip("+-").startswith("0x"):
                return int(t, 16)
            return float(t) if any(x in t for x in ".eE") else int(t)
        m = self._ident.match(self.s, self.i)
        if m:
            self.i = m.end()
            w = m.group()
            if w in ("true", "false", "null"):
                return {"true": True, "false": False, "null": None}[w]
        raise ParseError(f"JSON5: 不正な値 (pos {self.i})")

    def obj(self) -> dict:
        self.i += 1
        out = {}
        while True:
            self.ws()
            if self.s[self.i] == "}":
                self.i += 1
                return out
            if self.s[self.i] in "\"'":
                key = self.string()
            else:
                m = self._ident.match(self.s, self.i)
                if not m:
                    raise ParseError(f"JSON5: 不正なキー (pos {self.i})")
                key = m.group()
                self.i = m.end()
            self.ws()
            if self.s[self.i] != ":":
                raise ParseError(f"JSON5: ':' がありません (pos {self.i})")
            self.i += 1
            out[key] = self.value()
            self.ws()
            if self.s[self.i] == ",":
                self.i += 1
            elif self.s[self.i] != "}":
                raise ParseError(f"JSON5: ',' がありません (pos {self.i})")

    def arr(self) -> list:
        self.i += 1
        out = []
        while True:
            self.ws()
            if self.s[self.i] == "]":
                self.i += 1
                return out
            out.append(self.value())
            self.ws()
            if self.s[self.i] == ",":
                self.i += 1
            elif self.s[self.i] != "]":
                raise ParseError(f"JSON5: ',' がありません (pos {self.i})")

    _esc = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "v": "\v", "0": "\0"}

    def string(self) -> str:
        q = self.s[self.i]
        self.i += 1
        buf = []
        while True:
            if self.i >= len(self.s):
                raise ParseError("JSON5: 文字列が閉じていません")
            c = self.s[self.i]
            if c == q:
                self.i += 1
                return "".join(buf)
            if c == "\\":
                n = self.s[self.i + 1]
                if n == "u":
                    buf.append(chr(int(self.s[self.i + 2:self.i + 6], 16)))
                    self.i += 6
                    continue
                if n == "x":
                    buf.append(chr(int(self.s[self.i + 2:self.i + 4], 16)))
                    self.i += 4
                    continue
                if n == "\r" and self.s[self.i + 2:self.i + 3] == "\n":
                    self.i += 3
                    continue
                if n in "\n\r\u2028\u2029":
                    self.i += 2
                    continue
                buf.append(self._esc.get(n, n))
                self.i += 2
                continue
            buf.append(c)
            self.i += 1


def _parse_jp_date(s: str) -> datetime | None:
    m = re.search(r"(\d{4})/(\d{1,2})/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?", s or "")
    if not m:
        return None
    y, mo, d = int(m[1]), int(m[2]), int(m[3])
    h, mi = int(m[4] or 0), int(m[5] or 0)
    return datetime(y, mo, d, h, mi, tzinfo=JST)


def fetch_regulations(now: datetime) -> list[dict]:
    body, ctype = http_get(f"{BASE}/tukodome_map/data/traffic_regulation.json5")
    items = Json5.loads(body.decode("utf-8-sig", errors="replace"))
    if not isinstance(items, list):
        raise ParseError("traffic_regulation.json5 が配列ではありません")

    out = []
    for it in items:
        if not isinstance(it, dict):
            continue
        text = " ".join(str(it.get(k) or "") for k in
                        ("route", "start_point", "end_point", "remark", "reason"))
        kw = any(k in text for k in REG_KEYWORDS)
        pt = it.get("point") or []
        in_box = (
            isinstance(pt, list) and len(pt) == 2
            and all(isinstance(v, (int, float)) for v in pt)
            and REG_BBOX["lat_min"] <= pt[0] <= REG_BBOX["lat_max"]
            and REG_BBOX["lon_min"] <= pt[1] <= REG_BBOX["lon_max"]
        )
        if not (kw or in_box):
            continue

        content = str(it.get("content") or "")
        reason = str(it.get("reason") or "")
        if "冬期閉鎖" in reason:
            level = "seasonal"
        elif "通行止" in content:
            level = "closed"
        elif "チェーン" in content + reason:
            level = "chain"
        else:
            level = "info"
        start = _parse_jp_date(str(it.get("start_date") or ""))
        end = _parse_jp_date(str(it.get("end_date") or ""))
        if end and end < now:
            continue  # 終了済み
        out.append({
            "id": it.get("id"),
            "route": it.get("route") or "",
            "start_point": it.get("start_point") or "",
            "end_point": it.get("end_point") or "",
            "length": it.get("extention") or "",
            "start_date": it.get("start_date") or "",
            "end_date": it.get("end_date") or "",
            "content": content,
            "reason": reason,
            "remark": it.get("remark") or "",
            "level": level,
            "upcoming": bool(start and start > now),
            "match": "keyword" if kw else "area",
        })
    order = {"closed": 0, "chain": 1, "info": 2, "seasonal": 3}
    out.sort(key=lambda r: (r["upcoming"], order.get(r["level"], 9)))
    return out


def fetch_notices() -> list[str]:
    """トップのお知らせ（marquee.html）。コメントアウト分は除外"""
    html_text = fetch_text(f"{BASE}/Road/marquee.html")
    body = re.sub(r"<!--.*?-->", "", html_text, flags=re.S)
    body = re.sub(r"(?is)<(script|style|head)\b.*?</\1>", "", body)
    text = re.sub(r"<[^>]+>", "\n", body)
    lines = [clean(l) for l in text.split("\n")]
    return [l for l in lines if l and len(l) > 1][:10]


# ---------------------------------------------------------------------------
# メイン
# ---------------------------------------------------------------------------
def load_previous() -> dict:
    try:
        return json.loads(OUT_FILE.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}


def write_json(data: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = OUT_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, OUT_FILE)


def main() -> int:
    now = datetime.now(JST).replace(microsecond=0)
    prev = load_previous()
    errors: list[dict] = []
    success = 0

    def err(section: str, e: Exception) -> None:
        log.error("[%s] %s", section, e)
        errors.append({"section": section, "message": str(e)})

    # 1. 規制信号
    try:
        status = parse_signal_status()
        success += 1
    except Exception as e:  # noqa: BLE001
        err("規制信号", e)
        status = dict(prev.get("michinoku_status") or {"status": "unknown", "label": "取得失敗", "signals": []})
        status["stale"] = True

    # 2. 規制一覧
    try:
        regulations = fetch_regulations(now)
        success += 1
    except Exception as e:  # noqa: BLE001
        err("規制一覧", e)
        regulations = prev.get("regulations") or []

    # 3. お知らせ
    try:
        notices = fetch_notices()
        success += 1
    except Exception as e:  # noqa: BLE001
        err("お知らせ", e)
        notices = prev.get("notices") or []

    # 4. 観測地点
    prev_st = {s.get("id"): s for s in prev.get("stations") or []}
    stations = []
    for conf in STATIONS:
        try:
            st = parse_station(fetch_text(conf["url"]), conf)
            st["stale"] = False
            stations.append(st)
            success += 1
            log.info("観測 %s: %s %s", conf["id"], st["name"], st["latest"].get("time"))
        except Exception as e:  # noqa: BLE001
            err(f"観測:{conf['name']}", e)
            if conf["id"] in prev_st:
                old = dict(prev_st[conf["id"]])
                old["stale"] = True
                stations.append(old)

    # 5. カメラ
    try:
        cam_list = list_cameras()
        success += 1
    except Exception as e:  # noqa: BLE001
        err("カメラ一覧", e)
        cam_list = CAMERAS_FALLBACK
    prev_cam = {c.get("id"): c for c in prev.get("cameras") or []}
    cameras = []
    for cam in cam_list:
        try:
            c = parse_camera(cam)
            c["stale"] = False
            cameras.append(c)
            success += 1
            log.info("カメラ %s: %s %s", c["id"], c["name"], c["captured_text"])
        except Exception as e:  # noqa: BLE001
            err(f"カメラ:{cam['name']}", e)
            if cam["id"] in prev_cam:
                old = dict(prev_cam[cam["id"]])
                old["stale"] = True
                cameras.append(old)

    # 6. 画像の直リンク可否 → 不可ならダウンロード保存
    image_mode = "direct"
    live = [c for c in cameras if not c.get("stale")]
    if live and (FORCE_DOWNLOAD or not hotlink_allowed(live[0]["image_source"])):
        image_mode = "download"
        log.info("画像をダウンロード保存します（data/images/）")
        for c in live:
            try:
                download_image(c)
            except Exception as e:  # noqa: BLE001
                err(f"画像保存:{c['name']}", e)

    if success == 0:
        log.error("すべての取得に失敗しました。前回データを維持して終了します。")
        return 0

    data = {
        "version": VERSION,
        "updated_at": now.isoformat(),
        "updated_at_text": now.strftime("%Y/%m/%d %H:%M"),
        "source": {
            "name": "青森みち情報（青森県）",
            "url": f"{BASE}/cgi-bin/index.cgi",
            "camera_list_url": f"{BASE}/Road/livecamera.html",
            "snow_list_url": f"{BASE}/Road/yukijyoho.html",
            "regulation_map_url": f"{BASE}/tukodome_map/index.html?pLatitude=40.7985&pLongitude=140.9704&pZoom=11",
        },
        "image_mode": image_mode,
        "michinoku_status": status,
        "regulations": regulations,
        "notices": notices,
        "stations": stations,
        "cameras": cameras,
        "errors": errors,
    }
    write_json(data)
    log.info("出力完了: %s（成功 %d / エラー %d）", OUT_FILE, success, len(errors))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # noqa: BLE001  想定外の例外でも前回データは残す
        log.error("想定外のエラー（前回データを維持）:\n%s", traceback.format_exc())
        sys.exit(0)
