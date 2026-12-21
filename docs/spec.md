# UTOL AI 連携基盤 仕様書（v1.4）

> **改訂履歴**
> - **v1.0**: 初版仕様確定（4 層アーキテクチャ、Bridge + Standalone、MCP / CLI / Remote MCP、Phase 0〜3 ロードマップ）
> - **v1.1**: Phase 0 実ページ調査（[docs/phase0-dom-notes.md](./phase0-dom-notes.md)）の実測結果を反映（Quill Delta JSON、GET 限定 Allowlist 10 パス、教材 2 段階 DL / 課題 1 段階 DL、`opaqueredirect` 2 段検知、HTTP 200 `SystemError`、`utol_get_announcement` 追加）
> - **v1.2**: Claude との共同レビュー結果を反映（`new URL()` 正規化後 Allowlist＋クエリスキーマ＋名前付き Bridge 操作、DL パス末尾のパストラバーサル防止、DOM 隣接＋JS AST による Quill 抽出、双方向 HMAC 認証＋Origin/Host 検証のローカル脅威モデル、ホワイトリスト型 PII 出力制御、UUID ベース `attachmentRef`、バイナリチャンク WS 転送、Phase 1 先行スパイク項目）
> - **v1.3**: 追加セキュリティレビュー指摘を反映（ストリーム累計バイト数による 100MB 上限強制＋fetch 中断、HMAC-SHA256 ハンドシェイクの暗号学的固定長 nonce・一回限り消費・有効期限・定時間比較、URL 組立前のパスセグメント検証＋組立後の正規化済み Allowlist 2 段階検証）
> - **v1.4**: Claude / Antigravity / GitHub Copilot の 3 者レビューを反映（ロードマップを実環境検証・利用価値順へ再編し Markdown コピー補助を Phase 1d へ前倒し、Remote MCP と StandaloneFetcher を条件付き化、MCP 応答の軽量化、日本語 PDF の CMap 指定、Allowlist 二重定義の一致テスト、WSL2 向けトークン固定化、`utol doctor` 追加）

---

## 1. 概要・目的

UTOL（東京大学 LMS: `https://utol.ecc.u-tokyo.ac.jp`）上のコース情報・お知らせ・教材・レポート（課題）・テスト（試験・小テスト）・添付ファイル（PDF・配布資料・問題内画像）を、**ブラウザの画面操作なしで高速かつ安全に各種 AI から直接読み込めるようにする連携基盤**の仕様を定義する。

### 対象クライアントと接続方針
* **ローカル MCP 対応エージェント**（Antigravity, Claude Code, Codex, Claude Desktop 等）
  * `utol-mcp`（stdio）およびローカル Streamable HTTP 経由で連携する。
* **その他 AI エージェント**（Claude Duet, Muse, Dots 等）
  * 標準的な MCP および `utol` CLI の両対応でカバーする。
* **Web チャット**（ChatGPT, Claude.ai 等）
  * HTTPS トンネル越しの Remote MCP（Streamable HTTP + OAuth 2.1）で連携する。
  * Custom Remote MCP に非対応の Web チャット向けには、拡張機能からのワンクリック Markdown コピー／ファイル保存補助を残す。

### 技術スタック・対象環境
* **実装言語・ランタイム**: TypeScript (Node.js)
* **対象環境**: macOS / Windows 単体（および Linux / WSL2 互換のクロスプラットフォーム設計）
* **リポジトリ方針**: 既存の `UTOL_PLUSPLUS` リポジトリ内にモノレポ構成で同居させ、拡張機能とサーバー／CLI を一元管理する。

---

## 2. 全体アーキテクチャ（4 層構成）

ローカル常駐デーモン（`utol-daemon`）を中心に据えた 4 層構成を採用する。

```text
[1. AI クライアント層]
  ├─ Antigravity / Claude Code / Codex 等 ──▶ utol-mcp (stdio) ──┐
  ├─ Claude Duet / Muse / Dots 等 ──────────▶ MCP / CLI (`utol`) ─┼─▶ [utol-daemon (Node.js / TS)]
  └─ ChatGPT / Claude.ai (Web チャット) ────▶ HTTPS トンネル ─────┘      ├─ Streamable HTTP MCP (+ Host/Origin 検証 / Remote 時 OAuth 2.1)
       (※Custom MCP 非対応 UI は拡張のコピー／保存で補助)              ├─ 2. コアエンジン層 (utol-core)
                                                                        │    - 生 HTML パーサー (cheerio / linkedom 等)
                                                                        │    - Quill Delta 抽出 (DOM 隣接 + acorn AST) → Markdown
                                                                        │    - PDF / 画像 / 配布資料処理
                                                                        │    - SystemError 検知・ホワイトリスト型 PII 出力制御
                                                                        │    - キャッシュ / レート制限 / 監査ログ
                                                                        │    - Read-Only 安全ガード (正規化後 Method+Path+Query Allowlist)
                                                                        └─ 3. 取得抽象層 (Fetcher)
                                                                             ├─ BridgeFetcher (優先・普段使い)
                                                                             │     ▲ ws://127.0.0.1:<port>/bridge
                                                                             │     │ (Origin 検証 + 双方向 HMAC challenge-response)
                                                                             │     │ ※ 任意 URL ではなく名前付き操作のみ送信
                                                                             │  [UTOL_PLUSPLUS Chrome 拡張]
                                                                             │     └─ Service Worker が裏で GET fetch + バイナリチャンク中継
                                                                             │        + chrome.storage.sync 科目メモ読取
                                                                             │        + 必要時のみ開いているタブを DOM 読取
                                                                             └─ StandaloneFetcher (フォールバック)
                                                                                   └─ `utol login` 保存セッションで直接 HTTP 取得
                                                                                           │
                                                                                           ▼
                                                                             [4. UTOL (utol.ecc.u-tokyo.ac.jp)]
```

### `utol-daemon` 設計・マルチ環境運用ルール
1. **OS 差異の吸収**: Chrome Native Messaging のような OS 別レジストリ設定を不要とし、macOS / Windows / Linux / WSL2 で共通の WebSocket Bridge 方式を採用する。
2. **1 ユーザー 1 デーモン原則**:
   * デーモンは `127.0.0.1` のみに bind する（`0.0.0.0` への bind は厳禁）。
   * ポートは既定の固定ポート（例: `19283`、拡張ポップアップおよび設定で変更可）を使用する。
   * 起動中デーモンのメタ情報（`port`, `pid`, `tokenHash`）を `~/.utol-ai/daemon.json` に書き出し、`utol-mcp` / `utol` CLI は既存デーモンが生存していれば再利用し、未起動時のみ排他ロック＋stale PID 判定付きで自動起動（Windows は `detached: true`, `windowsHide: true`）する。
   * **WSL2 ↔ Windows 混在構成**: WSL2 と Windows では `~` が異なるため、環境変数 `UTOL_DAEMON_URL` / `UTOL_CONFIG_DIR` で接続先デーモンを明示指定可能とし、二重起動によるポート競合を防ぐ。`UTOL_DAEMON_URL` と併用する `UTOL_DAEMON_TOKEN`（ローカル API トークン）はデーモン再起動後も変わらないよう永続化（`0600`）または設定ディレクトリ共有で解決し、固定の環境変数設定で再接続できるようにする（Phase 1c）。

---

## 3. リポジトリ構成

Chrome に「パッケージ化されていない拡張機能」として読み込むディレクトリ内に `node_modules` やビルド用ツール群が混入すると読み込み遅延や警告の原因になるため、**拡張機能本体を `extension/` 配下に分離**する。

```text
UTOL_PLUSPLUS/
├── docs/
│   ├── spec.md                 # 本仕様書（v1.4）
│   ├── implementation-plan.md  # 段階別の作業計画とゲート
│   └── phase0-dom-notes.md     # Phase 0 実ページ調査メモ
├── extension/                  # Chrome に読み込む拡張機能本体
│   ├── manifest.json           # 現行の "key" を維持 + Service Worker (bridge.js) / popup / host_permissions / alarms
│   ├── period-times.js         # 既存機能（時間割の開始・終了時刻表示）
│   ├── header-buttons.js       # 既存機能（ヘッダー検索・時間割ボタン）
│   ├── course-memo.js          # 既存機能（科目メモ: chrome.storage.sync の `memo:<courseId>`）
│   ├── course-memo.css         # 既存機能（科目メモ用スタイル）
│   ├── bridge.js               # MV3 Service Worker (WS Bridge + 名前付き GET fetch + バイナリチャンク中継)
│   ├── active-tab-reader.js    # Phase 2: 開いている UTOL タブの受動 DOM 抽出（URL Allowlist + 注入要素除外）
│   └── popup.html / popup.js   # 接続状態表示・ペアリング設定・即時再接続・Remote Kill Switch
├── packages/
│   ├── core/                   # Fetcher 抽象 / 生 HTML & Quill AST パーサー / PDF・画像処理 / Allowlist ガード
│   ├── daemon/                 # 常駐サーバー (WS Bridge + Streamable HTTP MCP + OAuth 2.1)
│   ├── mcp/                    # stdio MCP エントリポイント (daemon へ接続・自動起動)
│   └── cli/                    # `utol` CLI エントリポイント
└── package.json                # pnpm / npm workspace 設定
```

> **既存拡張からの安全な移行手順（`chrome.storage.sync` 保護）**:
> 既存 `manifest.json` の `"key"` をそのまま引き継ぐことで拡張 ID は維持されるが、旧ディレクトリ版を先に削除するとローカル／sync ストレージの科目メモ（`memo:*`）が消えるリスクがある。移行時は必ず **(1) 既存メモのバックアップ（`chrome.storage.sync.get(null)`）→ (2) 新 `extension/` の読み込みと ID 一致確認 → (3) メモ残存確認** の手順を踏む（具体的な置換挙動は Phase 1 スパイクで確認する）。なお、本拡張はパッケージ化されていない拡張としての個人利用を前提とし、Chrome Web Store 配布時の権限再承認はスコープ外とする。

---

## 4. Fetcher（データ取得層）＆ コアパーサー仕様

### 4.1 二段 Fetcher 構成

| 項目 | `BridgeFetcher`（優先・普段使い） | `StandaloneFetcher`（フォールバック・Chrome 不在時） |
| :--- | :--- | :--- |
| **通信経路** | 拡張 Service Worker ↔ `ws://127.0.0.1:<port>/bridge` | Node.js HTTP クライアントから UTOL へ直接通信 |
| **認証方式** | 普段の Chrome ログイン済み Cookie（`credentials: "include"`、`host_permissions: ["https://utol.ecc.u-tokyo.ac.jp/*"]`） | `utol login` で初回だけブラウザログインし Cookie 保存 |
| **セッション保存** | ローカル保存不要（Chrome が管理） | OS キーチェーン（Linux/WSL で libsecret 不在時は `~/.utol-ai/session.enc` へフォールバック。暗号鍵管理は Phase 2 で詳細化） |
| **画面操作** | **なし**（Service Worker 内の `GET fetch` のみ） | **なし**（初回ログイン時のみブラウザを表示） |
| **接続維持** | 拡張側からの 20 秒ごとの ping（Chrome 116+ の WS アイドルタイマー更新）＋切断時は指数バックオフ＆`chrome.alarms`（最短 30 秒周期）＋`runtime.onStartup` / `onInstalled` ＋ポップアップ開封時の即時再接続 | 該当なし |
| **パース責務** | **SW には `DOMParser` が存在しないため、SW は生テキスト／バイナリの中継のみ**を行い、HTML / JS 解析はすべて Node 側（`packages/core`）で実行 | 同左（`packages/core`） |
| **拡張独自データ** | `chrome.storage.sync` から `memo:<courseId>` を取得可能（ペアリングトークンは必ず `chrome.storage.local` に分離保存） | 対象外（メモは省略） |

> **大容量バイナリの WS 転送仕様**:
> 実測で教材 PDF は 9.4MB 超のものが存在する。Base64 文字列を単一 JSON メッセージで送るとメモリ消費が 2〜3 倍に膨張するため、添付ファイル転送は **WebSocket バイナリフレームによるチャンク転送**を採用する：
> - **サイズ上限（既定 100MB）の二重強制**: SW 側で `Content-Length` を事前検査して上限超過時は即座に `FILE_TOO_LARGE` を返すことに加え、`Content-Length` 欠落（chunked 転送等）や不正値にも対応するため、**ストリーム読取中の累計受信バイト数も SW 側および daemon 受信側の双方で常時監視**する。累計が上限を超過した瞬間に `AbortController.abort()` で `fetch` とストリーム読取を中断し、WS 転送キャンセル通知を送って `FILE_TOO_LARGE` を返す（途中受信データは破棄）。
> - `response.body.getReader()` でストリーム読取し、256KB〜512KB 単位のチャンク（メタヘッダ `{ reqId, seq, last }` 付き）で送信。`ws.bufferedAmount` による背圧制御、キャンセル通知、リクエスト単位タイムアウト、`ws` サーバー側の `maxPayload` 明示設定を行う。

### 4.2 フォールバック・セッション切れ検知・エラー応答判定
* **フォールバック順**: `BridgeFetcher` が接続中かつ有効なら優先使用 → 未接続またはセッション切れなら `StandaloneFetcher` へフォールバック → いずれも不可なら `AUTH_REQUIRED` または `BRIDGE_OFFLINE` を返却。
* **セッション切れの 2 段検知**:
  * **UTOL の実挙動**: 未認証で `/lms/*` にアクセスすると UTOL の `https://utol.ecc.u-tokyo.ac.jp/login`（SSO 導線は `/saml/login?disco=true`）へリダイレクトされる。
  * **`BridgeFetcher`（ブラウザ `fetch`）**: `fetch(url, { method: "GET", credentials: "include", redirect: "manual" })` ではリダイレクトが **`res.type === "opaqueredirect"`（`status === 0`、`Location` 不可視）** として返る。正規 Allowlist URL で `opaqueredirect` を検知した場合に限り、TTL キャッシュを**必ず素通し**して `GET /lms/timetable` を `redirect: "follow"` で補助確認し、`new URL(res.url).pathname === "/login"`（または `/saml/`）であれば `AUTH_REQUIRED` と確定する（`redirect: "follow"` はこの固定 URL の補助確認専用とし、他のリクエストでは使用禁止）。
  * **`StandaloneFetcher`（Node.js HTTP）**: `redirect: "manual"` で **`3xx` ステータス全般**を検知し、`Location` の pathname が `/login` または `/saml/` なら `AUTH_REQUIRED` を返す。`3xx` を自動 follow してはならず、万一リダイレクト先へ再アクセスする場合も事前に Allowlist 検証を必須とする。
* **HTTP 200 エラー応答・断片応答・DL 失敗の判定**:
  * **フルページ HTML**: `<title>SystemError</title>`（`body.system-error-body`）を検知した場合は `UPSTREAM_ERROR`（または詳細情報 `detail: "SystemError"` 付きの判定）を返し、正常 HTML としてパースしない。404 応答は `NOT_FOUND`。
  * **お知らせ詳細断片（`/lms/coursetop/information/listdetail`）**: フルページではなく HTML 断片が返るため `<title>` 判定は効かない。応答テキスト中の `infoOpenError`（続く 1 文字の種別コード含む）および `#info_preview_coursetop` の有無で専用判定し、期間外・不存在は `NOT_FOUND` とする。
  * **添付ファイル DL**: 成功条件は **`Content-Disposition` が `attachment` であること**を主とし、実 MIME 種別はファイル先頭のマジックバイト（`%PDF-`, PNG/JPEG 等）で判定する。`Content-Disposition: attachment` が無く `text/html` 等が返った場合はエラーとし、HTML を誤ってバイナリ保存しない。0 バイト応答は一律エラーにはせず警告フラグを付与する。

### 4.3 生 HTML パース ＆ Quill Delta JSON 抽出仕様
* **生 HTML 専用設計**: ユーザーの Chrome では他拡張（`UTOL PLUS` 等）が画面 DOM に `a.task` や `.discardButton` 等を注入している。通常ツールはすべて `fetch` で取得した**サーバー返却の生 HTML** を `packages/core`（`cheerio` / `linkedom` 等）でパースし、他拡張クラスおよび実行時描画 DOM（`.ql-editor` 等）に依存しない。
* **Quill Delta JSON 抽出（DOM 隣接 ＋ JS AST 解析）**:
  * UTOL の本文は生 HTML 上は空 `<div>` であり、直前の `<script>` 内（CDATA コメント `/*<![CDATA[*/` 囲み）で `QuillUtil` インスタンスへ `.setJsonData(...)` で渡される。実測では教材で `'materialContentsBodyEditor'+0` のような連結式や `_QuillUtil.materialContents_0.setJsonData(...)` のような変数経由呼出、時間割ではオブジェクトリテラル形式が確認されており、単純な正規表現は破綻する。
  * そのため `utol-core` は以下の 2 段方式で抽出する：
    1. **DOM 隣接＋所属ブロック解決**: 対象要素（`div.material[id=<materialId>]` 内のエディタ、`#bodyEditor`、`#topInofrmationDetailParts`、テスト設問ブロック等）に隣接する `<script>` を特定する（特に `materialContentsBodyEditor<N>` の `<N>` はページ内並び順であり教材 ID ではないため、必ず親 `div.material[id]` の所属関係で紐づける）。
    2. **JS AST 解析（`acorn` 等）**: `<script>` を AST 化し、`setJsonData(...)` 呼出の第 1 引数を抽出。呼び出し元変数から `new QuillUtil(...)` の引数（単純な文字列＋数値連結は定数畳み込み）を解決し、JS 文字列リテラルは AST の `Literal.value` としてデコードしてから `JSON.parse` する（`JSON.parse('"' + s + '"')` は `\'` や `\x..` で壊れるため禁止）。
  * **空データ・例外時の縮退**:
    * 空エディタ `{"ops":[{"insert":"\n"}]}` は空文字列として扱う。
    * リテラル以外の引数・空文字・`null`・旧プレーンテキスト/HTML 形式が出現した場合はページ全体を `PARSE_ERROR` で落とさず、フォールバック本文（または空文字）＋警告メタデータに縮退する。
    * 未知の Delta `attributes` は無視してテキスト本体を保持する（実測確認済み: `bold`, `color`, `link`, `size`, `list`。加えて `italic`, `header`, `code`, `formula`, `image` にも対応）。
* **ID 形式**:
  * コース ID（`idnumber`）: `/^\d{4}_[0-9A-Z]+_[0-9A-Za-z-]+_\d{2}$/`
  * 教材 / 課題 / テスト / お知らせ ID: `/^\d{1,10}$/`
  * `objectName`: `/^\d{4}\/\d{2}\/\d{2}\/\d{2}\/[0-9a-f-]{36}$/`（末尾が UUID）
* **ホワイトリスト型 PII 出力制御**:
  * パーサーは**定義済みスキーマのフィールドのみ**を構造化 JSON に出力し、生 HTML や任意 DOM 断片をツール応答へ含めない（本番ビルドに raw 返却モードを入れない）。
  * ページ内や hidden input に含まれる `_csrf`, `_cid`, `personalId`, `pid`, UTAS リンクの `lms_c_cd`, ヘッダー `.login-view`、テスト結果ヘッダーの `学生証番号/(ユーザID)` 等は一切抽出・出力しない。

---

## 5. MCP ツール / CLI インターフェース仕様

すべてのツール・コマンドは **構造化 JSON + Markdown 本文** を基本とし、CLI は `--format md | json` で出力形式を切り替えられる。ただし MCP 応答では AI のコンテキスト消費を抑えるため、Markdown 全文と JSON 全文を同じテキストに重複して入れず、既定は Markdown 本文のみとし、構造化データは `structuredContent` または明示要求時にのみ返す。本文 Markdown には適切な上限長と打ち切り表示を設ける。また、UTOL から取得した教員作成文・掲示物等は AI にとって**信頼できない外部入力**であるため、ツール応答メタデータに外部コンテンツ由来であることを明示する。

### 5.1 ツール / コマンド一覧（全 10 ツール）

| MCP ツール名 | CLI コマンド例 | データソース（UTOL GET） | 役割・主な返却内容 |
| :--- | :--- | :--- | :--- |
| `utol_status` | `utol status` | `/lms/timetable`（疎通確認） | 接続方式（Bridge / Standalone）、ログイン有効性、Remote 公開 ON/OFF |
| `utol_list_courses` | `utol courses [--year YYYY] [--term 0A..0E] [--all]` | `/lms/timetable`（`--all` 時は `/lms/task` の `selectedIdnumber` も統合） | 履修コース一覧（`courseId` で重複除去し `schedules: [{ day, period }]` 配列で返却。集中講義区分、担当教員、教室変更・緊急連絡、`course-memo.js` のメモ） |
| `utol_list_tasks` | `utol tasks [--due-within 7d] [--type report\|examination\|survey] [--unsubmitted-only]` | `/lms/task`（GET 初期表示をクライアント側フィルタ。返却 HTML のフィルタ checkbox / select 状態を検査し全件でなければ警告付与） | 全コース横断の課題・テスト・アンケート一覧（コース紐付け、種別、タイトル、開始/締切、提出状況、各 ID） |
| `utol_get_course` | `utol course <courseId>` | `/lms/course?idnumber=<courseId>` | コースメタ（科目名・シラバス URL）、お知らせ一覧、教材一覧、課題一覧（提出状況含む）、テスト一覧（`提出済み` / `未解答` / 期間終了および実在 `href` ベースの状態区分） |
| `utol_get_announcement` | `utol announcement <courseId> <infoId>` | `/lms/coursetop/information/listdetail?idnumber=...&informationId=...` | コース内お知らせ詳細（タイトル、掲示日、発信者、Quill Delta 変換済み本文 Markdown）※明示呼出時のみ取得 |
| `utol_get_report` | `utol report <courseId> <reportId>` | `/lms/course/report/submission?idnumber=...&reportId=...`（**GET のみ**） | 課題タイトル、提出期間・再提出期限・期間外提出可否、AI 利用範囲、問題文（Markdown）、添付ファイル一覧（`attachmentRef` 付き）。提出状況はコースページ／`/lms/task` から補完 |
| `utol_get_material` | `utol material <courseId> <materialId>` | `/lms/course?idnumber=<courseId>`（キャッシュ利用・インライン抽出） | 教材タイトル、公開期間、説明文（Markdown）、外部リンク一覧（URL のみ返却・取得しない）、UTOL ファイル一覧（`attachmentRef`・`scanStatus`・更新日付き） |
| `utol_get_test` | `utol test <courseId> <testId>` | コース一覧 + **実在 `href` 駆動**で受験済みのみ `/lms/course/examination/takeresult` | テスト概要・期間・状態。コース HTML に `takeresult` リンクが実在する受験済みテストのみ設問・解答・正解・解説・フィードバック・配点を取得（学生証番号は除外）。URL を自力組立せず、未受験テスト（`taketop`）は概要のみ返す |
| `utol_get_attachment` | `utol attachment <attachmentRef> [--pages 1-5]` | 教材: `make/tempfile` → `material/setfiledown/*` / 課題: `report/submission_download/*` | 添付ファイルをローカル保存し、PDF テキスト（ページ範囲指定可）または画像・テキスト配布資料を返却 |
| `utol_read_active_tab` | `utol active-tab` | **Bridge 専用**（Chrome アクティブタブ DOM） | Phase 2: 現在 Chrome で開いている UTOL タブを受動抽出（許可 URL Allowlist + `script`/`form`/`input[type=hidden]`/`.login-view`/他拡張注入要素を除去したホワイトリスト抽出） |

> **設計上のスコープ注記**:
> - **全体お知らせ詳細**（時間割ヘッダー等の `POST /lms/course/information/listdetail`）は GET 限定方針のため Phase 1 スコープ外とする（時間割 HTML にインライン埋め込みされた重要お知らせ本文のみ必要に応じて参照対象とする）。
> - **全コース走査の禁止**: 実測で 44 コースの順次 GET に 45 秒超を要したため、全コースを横断走査する操作は行わず、横断一覧は `/lms/task`・`/lms/timetable` 等の集約ページを用いる。
> - **詳細系の先読み（prefetch）禁止**: お知らせ詳細・課題詳細・テスト結果等の閲覧は UTOL 側で既読化や閲覧履歴が記録されうるため、一覧取得時のバックグラウンド先読みは一切行わず、ユーザーの明示的なツール呼び出し時のみ取得する。
> - **`attachmentRef` の安定設計（UUID ベース）**:
>   - 課題添付: `rep:<courseId>:<reportId>:<objectUuid>`（位置インデックスは並び替え・追加でズレるため禁止。`objectName` 末尾の UUID を使用し、再パース時に不一致なら `NOT_FOUND`）
>   - 教材ファイル: `mat:<courseId>:<materialId>:<resourceId>:<objectUuid>`（再パース時に `resourceId` と UUID の一致を検証し、ファイル差し替えを検知する）
>   - 外部リンク教材（Google スライド等）は `{ kind: "external_link", title, url }` のみを返し `attachmentRef` を付与しない。

### 5.2 共通エラーコード
* `AUTH_REQUIRED`: UTOL 未ログインまたはセッション切れ（Chrome で UTOL を開くか `utol login` の実行を案内）
* `BRIDGE_OFFLINE`: Chrome 拡張が未接続かつ Standalone セッションも未設定
* `FORBIDDEN_ACTION`: Read-Only ポリシー違反（POST 要求、許可リスト外パス・クエリ、未受験テスト `taketop` 等）
* `NOT_FOUND`: 対象のコース・お知らせ・課題・教材・テスト・添付ファイルが存在しない（404 / `infoOpenError` / UUID 不一致を含む）
* `UPSTREAM_ERROR`: UTOL サーバー側エラー（HTTP 200 `<title>SystemError</title>`、5xx 等）
* `FILE_TOO_LARGE`: 添付ファイルが上限サイズ（既定 100MB）を超過
* `RATE_LIMITED`: ローカルまたは UTOL 側のレート制限に到達
* `PARSE_ERROR`: 想定外の HTML / レスポンス構造による解析失敗

---

## 6. 添付ファイル・画像・大容量データ処理仕様

### 6.1 UTOL ダウンロード通信プロトコル
いずれも **GET のみ・CSRF トークン不要**。

1. **教材ファイル（2 段階 GET）**
   * Step 1: `GET /lms/course/make/tempfile?fileName=<元ファイル名>&objectName=<objectName>&id=<resource_Id>&idnumber=<courseId>`
     * 応答本文をトリムし **`/^[0-9A-Za-z]{20}$/`** に完全一致することを検証する（不一致・HTML 応答時は即エラー。同一 `objectName` に対する連続呼出を防止）。
   * Step 2: `GET /lms/course/material/setfiledown/<safePathSegment>?fileName=...&fileId=<一時ID>&idnumber=...&resourceId=...&screen=1&contentId=<dlMaterialId>&endDate=<openEndDate>`
   * `scanStatus === "9"`（ウイルススキャン不可）の場合はメタデータに `virusScanUnavailable: true` を付与して明示する。
2. **課題添付ファイル（1 段階 GET）**
   * `GET /lms/course/report/submission_download/<safePathSegment>?reportId=<reportId>&idnumber=<courseId>&downloadFileName=<元ファイル名>&objectName=<objectName>&downloadMode=`
3. **パス末尾ファイル名の安全な生成（パストラバーサル防止）**
   * UTOL の `CommonUtil.makeDownFileName` は `encodeURI` を使うため `/`, `?`, `#`, `;`, `..` が残り、悪意ある・特殊なファイル名（例: `../../alldelete/<id>`）が URL 正規化で危険エンドポイントへ化けるリスクがある。
   * そのため UTOL 関数の単純再現は禁止し、**`<safePathSegment>` は `/`, `\`, `?`, `#`, `%`, `;` を `_` に置換し、`.` / `..` 単体セグメントを拒否した単一パスセグメント（さらに Phase 1 スパイクで固定名 `file` が通るなら固定名 `file`）**を用いる。
4. **保存ファイル名の決定**
   * ページ由来 `fileName` を優先し、`Content-Disposition: attachment;filename*=utf-8'ja'<pct>`（大文字小文字非区別・`decodeURIComponent` 例外処理付き）は照合用とする。ローカル保存時は必ず basename 化＋禁止文字置換を行う。

### 6.2 ローカルキャッシュ ＆ 形式別抽出仕様
* **ローカルキャッシュ保存先**: `~/.utol-ai/cache/attachments/<courseId>/<hash>_<sanitizedFilename>`（`<hash>` は `objectName` の SHA-256 先頭 16 桁）
* **PDF**:
  * `pdfjs-dist` 等を用いてページ単位でテキストを抽出する。
  * 日本語の CID フォントを使う講義 PDF でテキストが欠落・文字化けしないよう、`getDocument` に `cMapUrl` / `cMapPacked: true` と標準フォントデータの場所を必ず指定する。
  * 初回取得時はメタ情報（ファイル名・総ページ数・ファイルサイズ・ローカル保存パス）＋先頭チャンク（目安 15,000 文字）を返し、`pageStart` / `pageEnd`（CLI では `--pages`）指定で段階取得できる。
  * 抽出テキストが極端に少ない場合はスキャン PDF の可能性を検知して明示する。
* **画像（添付画像・問題内埋め込み画像）**:
  * マジックバイトで画像種別を判定し、ローカル保存＋MCP `ImageContent`（サイズ上限付き）およびローカルファイルパスを返却する。
  * ※ Quill `image` op による埋め込み画像 URL は Phase 0 で実例が無かったため、実例確認時に Allowlist 追加可否を判断する（`data:image/*` はそのまま対応可）。
* **その他配布資料（ソースコード / CSV / `.docx` / `.pptx` 等）**:
  * ローカル保存し、テキスト系ファイルは内容を返却、Office 文書等も可能な範囲でテキスト抽出に対応する。

---

## 7. 安全性・セキュリティ・負荷対策仕様

### 7.1 厳格な Read-Only ガード（名前付き操作 ＋ 組立前検証・正規化後 Allowlist 二段階検証）
UTOL では閲覧と提出が同一パス（`/lms/course/report/submission`）であり、かつ GET でも副作用を持つパス（`/lms/course/alldelete/*`, `/lms/timetable/log`, `/updateinfo/transition`）が存在する。WHATWG の `new URL()` 正規化ではドットセグメント（`..`, `.`, `%2e%2e` 等）が正規化時に除去されるため、**URL 組立前の入力検証**と**組立・正規化後の Allowlist 検証**の 2 段階で防御する。

* **名前付き操作ベースの Bridge プロトコル**: `extension/bridge.js` は daemon から**任意の URL を受け取らず**、`{ op: "getCourse", params: { idnumber } }` のような限定された名前付き操作のみを受け取り、拡張機能側の固定パス・テンプレート＋`URLSearchParams` により URL を組み立てる（文字列連結は禁止）。
* **Stage 1: URL 組立前のパスセグメント＆パラメータ検証（`utol-core` ＆ `extension/bridge.js` 双方）**:
  1. 動的パスセグメント（`<1seg>`）を URL テンプレートへ埋め込む前に、生入力およびパーセントデコード後の値の両方について `.` / `..` 一致、および `/`, `\`, `?`, `#`, `;`, `%`, 制御文字の含有を拒否（または安全文字へ事前サニタイズ後に厳格検証）する。
  2. 全クエリパラメータを下記スキーマの正規表現で事前検証し、未知キーを拒否した上で `URLSearchParams` のみで付与する。
* **Stage 2: URL 組立・正規化後の Allowlist 二重検証（`utol-core` ＆ `extension/bridge.js` 双方）**:
  1. `new URL(builtUrl)` で正規化した後の `origin` が完全一致で `https://utol.ecc.u-tokyo.ac.jp` であること。
  2. HTTP メソッドが **`GET` のみ** であること（全 `POST` / `PUT` / `DELETE` / `PATCH` を `FORBIDDEN_ACTION` 遮断）。
  3. 正規化後 `pathname` に `;`（Spring/Tomcat パスパラメータ）、`//`、末尾 `/`、ファイル名セグメント以外の `%` エンコードを含まないこと。
  4. 正規化後 `pathname` およびクエリキー集合が以下の許可テーブル（`<1seg>` は `/` を含まない**ちょうど 1 セグメント限定**）に完全一致すること：

| 許可パス（すべて GET のみ） | 許可クエリパラメータ（スキーマ） | 用途・備考 |
| :--- | :--- | :--- |
| `/lms/timetable` | `risyunen` (`^\d{4}$`, 任意), `kikanCd` (`^(0[A-E])?$`, 任意) | 時間割・履修コース一覧 |
| `/lms/task` | なし（クエリ不可） | 全コース横断の課題・テスト一覧 |
| `/lms/course` | `idnumber`（コース ID 正規表現、必須） | コーストップ（教材・課題・テスト・お知らせ一覧） |
| `/lms/coursetop/information/listdetail` | `idnumber`（必須）, `informationId` (`^\d{1,10}$`, 必須) | コース内お知らせ詳細 |
| `/lms/course/report/submission` | `idnumber`（必須）, `reportId` (`^\d{1,10}$`, 必須) | 課題詳細閲覧（**GET のみ**。同パス POST は提出のため厳禁） |
| `/lms/course/report/submission_download/<1seg>` | `reportId`, `idnumber`, `downloadFileName`, `objectName`（必須）, `downloadMode`（空文字） | 課題添付 DL（1 段階 GET） |
| `/lms/course/make/tempfile` | `fileName`, `objectName`, `id` (`^\d{1,10}$`), `idnumber`（必須） | 教材 DL 用一時 ID 取得（一時ファイル生成のみ、同一 `objectName` 連打防止） |
| `/lms/course/material/setfiledown/<1seg>` | `fileName`, `fileId` (`^[0-9A-Za-z]{20}$`), `idnumber`, `resourceId` (`^\d{1,10}$`), `screen` (`^1$`), `contentId` (`^\d{1,10}$`), `endDate` | 教材ファイル DL（2 段階 GET） |
| `/lms/course/examination/takeresult` | `idnumber`（必須）, `examinationId` (`^\d{1,10}$`, 必須) | 受験済みテスト結果閲覧（コース HTML の実在 `href` 駆動） |

*(※ `/lms/material` は 200KB 超の大型一覧であり Phase 1 では不要なため、初期 Allowlist からは外し、必要性が明確になった場合のみ追加する。)*

* **二重定義の一致保証**: 上記の検証は `packages/core` と `extension/allowlist-guard.js` の双方に実装されるため、同一のテストケース（許可・拒否の両方）を両実装に流す一致テストを置き、片方だけの変更で規則がずれないようにする。

* **明示的禁止対象（Allowlist 外として遮断）**:
  * 全 `POST`（`/lms/course/report/submission`, `/lms/task`, `/lms/task/changeNoSubmission`, `/lms/coursetop/enrollpaticipant`, `/lms/coursetop/unenrolment`, `/consent/consent/check`, `/login` ほか）
  * `/lms/course/alldelete/*`（GET 削除系エンドポイント）
  * `/lms/course/examination/*` のうち `takeresult` 以外すべて（`taketop` は副作用の可能性が否定できないため安全側で禁止）
  * `/lms/course/surveys/take`, `/lms/timetable/log`, `/updateinfo/transition`, `/lms/course/settings/*`, `/common/settings`, `/logout`

### 7.2 ローカル Bridge ＆ ローカル HTTP の脅威モデル
1. **ポート横取り・リプレイ対策（双方向 HMAC-SHA256 challenge-response）**:
   * 悪意あるローカルプロセスが先に `127.0.0.1:<port>` を待ち受けて共有トークンを詐取する攻撃、および過去の認証メッセージのリプレイを防ぐため、**共有トークンを平文で送信しない**。
   * **ハンドシェイク手順**: WS 接続ごとに拡張が `clientNonce` を送信 → daemon が `serverNonce` と `HMAC-SHA256(token, "server:" + clientNonce + ":" + serverNonce)` を返却 → 拡張が daemon の正当性を検証した後にのみ `HMAC-SHA256(token, "client:" + serverNonce + ":" + clientNonce)` を返却し、daemon が検証して認証完了する。
   * **Nonce・検証要件**:
     * `clientNonce` / `serverNonce` は双方とも暗号学的乱数（`crypto.getRandomValues` / `crypto.randomBytes`）で生成した**固定長 32 バイト（256 bit、hex/base64url 表現を厳格検証）**とする。
     * Nonce は**WS 接続ごとに一回限り生成・検証後に即時破棄（再利用不可）**とし、ハンドシェイク未完了のまま**有効期限（例: 10 秒）**を超過または検証失敗した場合は即座に WS 接続を切断する。
     * HMAC 検証は必ず**定時間比較**（Node 側は `crypto.timingSafeEqual`、SW 側は Web Crypto `crypto.subtle.verify` または定時間バイト比較）で行う。
2. **Web ページからの不正 WS 接続対策**:
   * daemon は WS アップグレード時に **`Origin === "chrome-extension://<manifest key 由来固定 ID>"`** を厳格検証する（さらに HMAC 認証を必須化）。
3. **ローカル Streamable HTTP の DNS Rebinding 対策**:
   * `Host` ヘッダが `127.0.0.1:<port>` / `localhost:<port>` であること、および `Origin` ヘッダ（存在時）の厳格検証を必須とする（MCP 仕様準拠）。
4. **秘密情報の保管権限**:
   * 拡張側ペアリングトークンは **`chrome.storage.local`** に保存（`chrome.storage.sync` への保存禁止）。
   * daemon 側設定・トークン（`~/.utol-ai/`）は POSIX 環境でディレクトリ `0700`・ファイル `0600`、Windows NTFS 環境ではユーザー限定 ACL を適用する。

### 7.3 UTOL サーバーへの負荷対策
* **同時リクエスト数**: 最大 2 並列
* **最小リクエスト間隔**: 300ms 程度を目安にスロットリング
* **TTL キャッシュ**:
  * 時間割・課題一覧（`/lms/timetable`, `/lms/task`）: 5 分
  * コース詳細・お知らせ・課題詳細・テスト結果: 2 分（教材詳細 `utol_get_material` はコース詳細キャッシュを共有。課題詳細の連続 GET を避け、ユーザーが開いている提出フォームへの干渉リスクを抑える）
  * 添付ファイル: `objectName` ベースで永続キャッシュ（`forceRefresh` で再取得可）

### 7.4 Remote MCP（Web チャット向け）のセキュリティ
* **公開経路**: Cloudflare Tunnel (`cloudflared`) または Tailscale Funnel による HTTPS 公開。
* **認証・認可**: MCP 標準の **OAuth 2.1 + PKCE** を `utol-daemon` に実装。同意画面でのローカル本人確認（拡張ポップアップ承認またはワンタイムコード）、クライアント登録制御、短寿命トークン、スコープ制限を Phase 3 で詳細設計する。
* **Remote 既定スコープ制限**: Remote 公開時は安全のため、**テスト結果（成績）・個人科目メモ・添付 DL を既定で無効**とし、明示的オプトインでのみ許可する。
* **デフォルト OFF ＆ 即時 Kill Switch**: 明示起動時のみ公開し、拡張ポップアップまたは `utol remote stop` で即時遮断できる。
* **監査ログ**: 全アクセス（日時・クライアント識別子・呼び出しツール名・コース/コンテンツ ID）を `~/.utol-ai/audit.log` に記録する（ファイル名に個人名が入り得るため添付ファイル名はハッシュまたはマスク記録とし、Cookie・トークン・PII は一切記録しない）。

---

## 8. 開発ロードマップ

> v1.4 で「技術レイヤー順」から「**実環境での検証と利用価値の順**」へ並べ替えた。段階ごとの作業内容と進む条件（ゲート）の詳細は [docs/implementation-plan.md](./implementation-plan.md) を正とする。個人利用（パッケージ化されていない拡張）を前提とし、他の学生へ配布する場合は優先順位を見直す。

### Phase 0: UTOL 実ページ構造調査（✅ 完了）
* 実 UTOL アカウント＋Claude in Chrome で全主要ページの生 HTML・ネットワーク仕様を調査し、[docs/phase0-dom-notes.md](./phase0-dom-notes.md) に記録完了。
* 未確認ケース（Quill `image` / `formula` op、提出済み課題の表示構造、掲示板・出席・コース内メッセージ）は実例が出たタイミングで随時補完する。

### Phase 1: MVP（ローカル基盤）
9 ツール分の実装（`packages/{core,daemon,mcp,cli}`、`extension/bridge.js` ほか）は先行して書き上がっているため、Phase 1 の残りは**新規実装ではなく実 UTOL での検証と修正**が中心となる。ユニットテストが通っていても、実 UTOL で確認するまでは完了扱いにしない。ローカル Bridge の双方向 HMAC・Origin 検証は Phase 1 から必須とする（§7.2）。

#### 1a. スパイク検証と現状のコミット
* 現状の Phase 1 実装を基準点としてコミットする。
* 以下 4 項目を検証し、合否・Chrome バージョン・OS・日時・観測したステータス／ヘッダー・NG 時の対処を `phase0-dom-notes.md` に記録する（スパイク 1 が NG の場合は Bridge 方式を再設計する）。
  1. **MV3 Service Worker Cookie 送信確認**: `host_permissions` 付き SW から `fetch(..., { credentials: "include", redirect: "manual" })` で UTOL セッション Cookie が確実に送られるか（SameSite / Partitioned 属性の影響確認）。
  2. **DL パス固定名確認**: `/lms/course/material/setfiledown/file?...` および `/lms/course/report/submission_download/file?...` のように固定パス名で DL 可能か確認（可能なら信頼できないファイル名を URL パスへ一切入れずに済む）。
  3. **課題詳細 GET と提出フォームの非干渉確認**: ブラウザで課題提出画面を開いた状態で裏から `GET /lms/course/report/submission` を実行しても、開いているフォームの `_cid` / `_csrf` が無効化されないか確認。
  4. **`extension/` 移行時の `chrome.storage.sync` 保持確認**: バックアップの上で `"key"` 維持による ID 同一性と科目メモ残存を確認。
* スパイク 2 の結果で DL パス組立を確定し、`packages/core` と `extension/allowlist-guard.js` の Allowlist 一致テストを追加する（§7.1）。

#### 1b. 縦切り E2E（一覧系）と実 HTML での補強
* `utol_status` → `utol_list_courses` → `utol_list_tasks` を CLI と stdio MCP から実 UTOL データで動作させる。
* 取得した生 HTML を匿名化して実フィクスチャ化し、パーサーテストに追加する。
* MCP 応答を軽量化する（§5 冒頭）。
* 1 週間の日常利用で失敗を記録し、パーサー・フィクスチャへ反映する。

#### 1c. 詳細系・添付 PDF の実地確認と `utol doctor`
* 詳細系ツールと `utol_get_attachment` を実 UTOL で検証する（課題詳細はキャッシュせず GET のみ、スパイク 3 の結果に従う）。
* 日本語 PDF 向けに CMap を設定する（§6.2）。
* `utol doctor`（実 UTOL スモークテスト＋実フィクスチャとの構造差分報告）を追加し、UTOL 側の HTML 変更を早期検知する。
* WSL2 ↔ Windows 構成でのトークン固定化（§2）と、各 MCP クライアントへの登録・ペアリング・stale PID 復帰手順の文書化。

#### Phase 1 完了条件
* `utol_read_active_tab` 以外の 9 ツールが stdio MCP と CLI の双方から実 UTOL に対して動作し、`utol doctor` が通り、既存機能（時間割時刻表示・ヘッダーボタン・科目メモ）が壊れていないこと。

#### 1d. 拡張からのワンクリック Markdown コピー／添付保存（旧 Phase 3 から前倒し）
* Custom MCP 非対応の Web チャット（ChatGPT / Claude.ai 等）への最も低コスト・低リスクな対応経路として、Remote MCP より先に実装する。Claude Desktop はローカル MCP をそのまま利用できる。

### Phase 2: 受動タブ読取（＋ Standalone は条件付き）
* `utol_read_active_tab`（`extension/active-tab-reader.js`：`scripting` / `activeTab` 権限追加、URL Allowlist＋注入要素・hidden input 除去のホワイトリスト抽出）。
* 提出済み課題の提出物/フィードバック表示・埋め込み画像/数式の補完対応。
* `StandaloneFetcher` は、1b〜1c の利用中に UTOL セッションの実寿命と「Chrome 不在時に使いたい場面」を計測し、必要性が確認された場合のみ実装する（`utol login` による初回ブラウザ認証＋OS キーチェーン／暗号化ファイル保存、3xx 検知＋リダイレクト先 Allowlist 検証）。作らない場合も判断と根拠を記録する。

### Phase 3: Web チャット向け Remote MCP（オプトイン・保留）
* **着手条件**: 1d のコピー補助とローカル MCP では不足する具体的な必要が生じた場合のみ。LMS セッションへの入口を外部に開くため、本計画で最もリスクが高い。
* `utol-daemon` への Streamable HTTP + OAuth 2.1 + PKCE（ローカル同意フロー・スコープ制限付き）実装。
* Cloudflare Tunnel / Tailscale Funnel 連携、`popup.html` 上の Kill Switch 整備、Remote 既定スコープ制限（§7.4）。
