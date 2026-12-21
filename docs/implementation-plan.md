# 実装の進め方（Phase 別概要）

> 詳細な仕様・根拠は [spec.md](./spec.md)（v1.4）、実ページの調査結果は [phase0-dom-notes.md](./phase0-dom-notes.md) を参照。
> このファイルは「どの順番で何を作り、何ができたら次へ進むか」をまとめた作業用の見取り図。
>
> **改訂（2026-12-12）**: Claude / Antigravity / GitHub Copilot の 3 者レビューを反映し、「技術レイヤー順」から「**実環境での検証と利用価値の順**」に並べ替えた。Phase 1 のコードはほぼ書き上がっている一方、実 UTOL での動作確認がまだ 1 件も無いことを最大のリスクとして扱う。

## 前提

- **個人利用を前提**とする（パッケージ化されていない拡張、拡張 ID は `manifest.json` の `"key"` 固定）。他の学生にも配る場合は、導入手順・ペアリング・同意・サポート負荷・脅威モデルの文書化が必要になり、優先順位を見直す。

## 全体の流れ

| 段階 | 目的 | 進む条件（ゲート） | 状態 |
| :--- | :--- | :--- | :--- |
| 0 | UTOL 実ページ構造の調査 | `phase0-dom-notes.md` 完成 | ✅ 完了 |
| 1a | スパイク検証と現状のコミット | 4 スパイクの結果が記録され、致命的な NG が無い | 🔜 次にやる |
| 1b | 縦切り E2E（一覧系）と実 HTML での補強 | Claude Code から実データで `status` / `courses` / `tasks` が動き、1 週間の日常利用に耐える | 未着手 |
| 1c | 詳細系・添付 PDF の実地確認と `utol doctor` | 全 9 ツールが実 UTOL で動き、`utol doctor` が通る | 未着手 |
| 1d | 拡張からのワンクリック Markdown コピー | ChatGPT / Claude.ai にコピーで渡せる | 未着手 |
| 2 | 受動タブ読取（Standalone は必要性が確認できたときだけ） | `utol active-tab` が動く | 未着手 |
| 3 | Remote MCP（オプトイン） | 1d とローカル MCP で足りないと分かったときだけ着手 | 保留 |

基本方針（全段階共通）:

- **GET のみ・名前付き操作のみ**。任意 URL は送らず、組立前のパスセグメント検証と正規化後 Allowlist の 2 段階で確認する（spec §7.1）。
- **全コース走査と詳細の先読みはしない**。横断一覧は `/lms/task`・`/lms/timetable` を使い、詳細はツールが明示的に呼ばれたときだけ取得する（spec §5.1 注記）。
- UTOL 由来の本文は **信頼できない外部入力** として扱い、PII は許可したものだけ出力する。外部リンクや埋め込み画像の URL も同じく信頼しない（返すだけで取得しない）。
- ローカル Bridge の双方向 HMAC と Origin 検証は **Phase 1 から必須**（`127.0.0.1` の WS はログイン済み LMS セッションへの入口になるため）。後回しにできるのは Phase 3 の OAuth のみ。
- **新しい機能を足すより、実環境での検証を先にやる**。ユニットテストが通っていても、実 UTOL で確かめるまでは「完了」と扱わない。

---

## Phase 0: UTOL 実ページ構造調査（✅ 完了）

- 実アカウントで主要ページの生 HTML・通信仕様を調べ、`phase0-dom-notes.md` に記録済み。
- 分かったこと: 本文は Quill Delta JSON、DL は教材が 2 段階・課題が 1 段階、セッション切れは `opaqueredirect`、エラーでも HTTP 200 で `SystemError` が返る、など。
- 残り（Quill の `image` / `formula`、提出済み課題の表示、掲示板・出席など）は実例が出たときに追記する。

---

## Phase 1: MVP（ローカル基盤）

### 現状（2026-12-12 時点）

- `packages/{core,daemon,mcp,cli}` と `extension/bridge.js`・`allowlist-guard.js`・`popup` に、9 ツール分の実装がほぼ揃っている（約 7〜9k 行）。
- **ただし全部まだコミットされておらず、実 UTOL での動作確認も 0 件**。
- パーサーのテストは手書きの合成 HTML だけで、Phase 0 で取った実 HTML のフィクスチャはまだ無い。

### 1a. スパイク検証と現状のコミット

ここで NG が出たら設計を見直す。特にスパイク 1 が通らないと Bridge 方式そのものが成り立たない。

1. **現状のコミット**: 今の Phase 1 実装を、ひとまとまりの基準点としてコミットする。
2. **4 スパイクを実施**し、結果を `phase0-dom-notes.md` に記録する。記録項目は「合否・Chrome バージョン・OS・日時・観測したステータスとヘッダー・NG 時の対処」。
   1. MV3 Service Worker から `credentials: "include"` + `redirect: "manual"` で UTOL の Cookie が送られるか（SameSite / Partitioned の影響含む）。
   2. DL URL のパス末尾を固定名 `file` にしても落とせるか。
   3. 課題提出画面を開いたまま裏で `GET /lms/course/report/submission` をしても、フォームの `_cid` / `_csrf` が無効にならないか。
   4. `extension/` への移行後も拡張 ID が変わらず、科目メモ（`chrome.storage.sync` の `memo:*`）が残るか。**事前に `chrome.storage.sync.get(null)` でバックアップする。**
3. **スパイク結果の反映**: スパイク 2 の結果で DL パスの組立を確定させる。
4. **Allowlist の二重定義対策**: `packages/core/src/allowlist.ts` と `extension/allowlist-guard.js` が手作業で同じ規則を持っているため、両者に同じテストケースを流す**一致テスト**を追加する（どちらかだけ変更されたら落ちるようにする）。

### 1b. 縦切り E2E（一覧系）と実 HTML での補強

1. `utol status` → `utol courses` → `utol tasks` を、CLI と Claude Code（`utol-mcp` stdio）から**実 UTOL のデータで**動かす。
2. このとき取得した生 HTML を**匿名化して実フィクスチャとして保存**し、パーサーのテストに加える（氏名・学籍番号・`_csrf` / `_cid` などは置換する）。
3. 実データとずれたパーサーを直す。
4. **MCP 応答の軽量化**: 現在は Markdown 全文と JSON 全文を毎回両方返しており、AI のコンテキストを倍消費する（`packages/mcp/src/server.ts` の `textAndJsonResponse`）。既定を Markdown のみにし、JSON は要求時か `structuredContent` で返す形にする。
5. **1 週間の日常利用**: 「今週締切の課題は？」などを実際に AI に聞いて使う。失敗はログに残し、フィクスチャとパーサーに反映する。

### 1c. 詳細系・添付 PDF の実地確認と `utol doctor`

1. `course` / `announcement` / `report` / `material` / `test` / `attachment` を実 UTOL で 1 件ずつ確認する（実装は済んでいるので、作るのではなく検証と修正）。
   - `report` は**キャッシュしない・GET のみ**を徹底し、スパイク 3 の結果に従う。
2. **日本語 PDF 対応**: `pdfjs-dist` の `getDocument` に `cMapUrl` / `cMapPacked: true`（と標準フォント）を指定する。現状は未指定のため、日本語の CID フォントを使った講義 PDF でテキストが欠けたり文字化けしたりする恐れがある。
3. **`utol doctor`** を追加する: 実 UTOL に対して、疎通・認証・時間割/課題/コースのパース・ログイン画面へのリダイレクト検知・`SystemError` 検知を確認し、実フィクスチャとの構造のずれを報告する。UTOL の HTML 変更をいち早く検知するのが目的。
4. **導入まわりの整備**:
   - WSL2 ↔ Windows の構成で、`UTOL_DAEMON_TOKEN` がデーモン再起動のたびに変わる（`localApiToken` が毎回ランダム）ため、固定の環境変数設定が使えない問題を直す（設定ディレクトリ共有、またはトークンの永続化）。
   - Claude Code / Claude Desktop / Codex / Antigravity への MCP 登録手順、ペアリング手順、stale PID からの復帰手順を README にまとめる。

### Phase 1 の完了条件

- Claude Code などから `utol-mcp`（stdio）経由で、`utol_read_active_tab` 以外の 9 ツールが**実 UTOL に対して**動く。
- 同じ操作が `utol` CLI からもできる。
- `utol doctor` が通る。
- 既存機能（時間割の時刻表示・ヘッダーボタン・科目メモ）が `extension/` 移行後も壊れていない。

### 1d. 拡張からのワンクリック Markdown コピー（旧 Phase 3-3 を前倒し）

- 開いている科目・課題・お知らせのページから、本文を Markdown でコピーしたり添付を保存したりするボタンを拡張に付ける。
- トンネルも OAuth も不要で、ChatGPT / Claude.ai などの Web チャットに一番安く対応できる。
- Claude Desktop はローカル MCP がそのまま使えるため、Web チャットのうち「Claude を使いたい」需要はこれと合わせて大半を満たせる見込み。

---

## Phase 2: 受動タブ読取（＋ Standalone は条件付き）

1. **`utol_read_active_tab`**: `extension/active-tab-reader.js` を追加し、`scripting` / `activeTab` 権限で開いている UTOL タブの DOM を読む。URL Allowlist を通し、`script`・`form`・hidden input・ログイン画面・他拡張の注入要素を除いた上で、許可した要素だけを抽出する。
2. **表示の補完**: 提出済み課題の提出物・フィードバック、Quill の埋め込み画像・数式に対応する（実例が出たものから）。
3. **`StandaloneFetcher` は判断のための計測から**: まず UTOL セッションの実際の寿命と「Chrome を開いていない状態で使いたい場面」がどれだけあるかを 1b〜1c の利用中に記録する。必要性がはっきりした場合のみ、`utol login`（SSO + 多要素認証）、セッションの保存方式（OS キーチェーン / 暗号化ファイルと鍵管理）、3xx 検知とリダイレクト先の Allowlist 確認を実装する。

### Phase 2 の完了条件

- 開いている UTOL タブの内容を `utol active-tab` で読める。
- Standalone を作るかどうかの判断と根拠（計測結果）が記録されている。

---

## Phase 3: Web チャット向け Remote MCP（オプトイン・保留）

**着手条件**: 1d のコピー機能とローカル MCP（Claude Desktop 等）では足りないという具体的な必要が出たとき。家の外から LMS セッションへの入口を開けることになるため、計画全体で最もリスクが高い。

1. `utol-daemon` に Streamable HTTP MCP と OAuth 2.1 + PKCE を実装する（ローカルでの同意確認、クライアント登録制御、短寿命トークン、スコープ制限）。
2. Cloudflare Tunnel / Tailscale Funnel との連携手順を用意する。公開は既定で OFF にし、popup と `utol remote stop` ですぐ止められるようにする。
3. Remote 時の既定スコープ制限（成績・科目メモ・添付 DL は既定で無効）を spec §7.4 どおり実装する。

### Phase 3 の完了条件

- ChatGPT / Claude.ai から HTTPS 越しに MCP ツールを呼べる。
- 公開の ON/OFF、Kill Switch、全アクセスの監査ログ記録が確認できる。
