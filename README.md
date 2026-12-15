# みちのく有料道路 状況モニター

作成日 : 2026-12-06 / 更新日 : 2026-12-15 / バージョン : β1.4.0

青森みち情報（koutsu-aomori.com）から、みちのく有料道路と周辺の積雪・気温・ライブカメラ・通行規制を
GitHub Actions で30分ごとに取得し、GitHub Pages で1画面に表示する非公式ダッシュボードです。

## 構成

```
index.html / style.css / app.js      ダッシュボード（GitHub Pages で公開）
scripts/fetch_road_info.py           データ取得（標準ライブラリのみ／予備の保存データ用）
gas/Code.gs                          リアルタイム取得用 GAS（Webアプリとしてデプロイ）
data/road_data.json                  取得結果（Actions が自動更新）
data/images/                         画像ダウンロード方式時の保存先
.github/workflows/update_data.yml    30分おき＋手動実行
```

## 気温による色分け

観測地点の最新気温が 0℃以下のとき、観測カード全体の背景色が 0.1℃ ごとに連続的に変わります。
目安：0℃ 水色 → -3℃ 青 → -6℃ 濃い青 → -9℃ 青紫 → -12℃以下 紫（基準は `app.js` の `COLD_STOPS`）

## リアルタイム取得（GAS）

ページを開いたとき・「更新」ボタンを押したときに、GAS 経由で公式サイトから最新を取得します。

1. script.google.com で新規プロジェクトを作成し、`gas/Code.gs` の内容を貼り付け
2. デプロイ → 新しいデプロイ → ウェブアプリ（実行：自分／アクセス：全員）
3. 発行された URL を `app.js` の `LIVE_API_URL` に設定

GAS 側で結果を5分間キャッシュするため、公式サイトへのアクセスは最大5分に1回です。
GAS の取得に失敗した場合は、GitHub Actions が保存した `data/road_data.json` を表示します。

## ローカル確認

```
python scripts/fetch_road_info.py
python -m http.server 8000
# → http://localhost:8000/
```

## 設定

- 観測地点・カメラと観測点の対応：`scripts/fetch_road_info.py` の `STATIONS` / `CAMERA_STATION`
- 規制情報の抽出範囲：`REG_KEYWORDS` / `REG_BBOX`
- 画像を常にリポジトリへ保存したい場合：ワークフローの env に `FORCE_DOWNLOAD_IMAGES: '1'`
  （通常は直リンク。外部Refererで4xxになった場合は自動でダウンロード方式に切り替わります）

## 出典

データ・画像の著作権は青森県（青森みち情報）に帰属します。運転前には必ず公式情報を確認してください。
