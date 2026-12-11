# Phase 0: UTOL 実ページ構造調査メモ

- 調査日: 2026-12-11（2026 年度 A 学期中、ログイン済み学生アカウント）
- 方法: Claude in Chrome でページコンテキストから `fetch(url, { credentials: "same-origin" })` により**サーバー返却の生 HTML** を取得し、`DOMParser` で構造のみ解析。状態変更操作（提出・受験開始・提出不要切替・通知既読化等）は一切実行していない。
- 匿名化: ID・氏名・科目名・トークン値は記載しない。ID は `<COURSE_ID>`, `<REPORT_ID>` 等で表記。

---

## 0. 全体所見（Phase 1 設計に直結する要点）

1. **本文は生 HTML に入っていない（Quill Delta JSON）。** 課題本文・教材説明・お知らせ本文・テスト問題文はすべて、空の `<div id="...Editor...">` と、直前のインライン `<script>` 内の
   `new QuillUtil('<editorId>', true)` → `.setJsonData("<Delta JSON 文字列>", 'reference')` で描画される。
   画面 DOM の `.ql-editor` は UTOL 自身の JS が実行時に生成したもの。**パーサーはインラインスクリプトから Delta JSON を抽出して Markdown に変換する**必要がある（`ops[].insert` / `attributes.link|bold|color|size|list` など。数式は KaTeX＝`formula` op の可能性あり）。
2. **閲覧と提出が同一 URL。** 課題詳細 `GET /lms/course/report/submission` は閲覧、同 URL への `POST`（`_method=post`, `_csrf`）が提出。**Allowlist は「パス」ではなく「メソッド＋パス」で判定**し、Bridge は原則 `GET` のみ許可すること。
3. **ダウンロードは GET のみ・CSRF 不要。** 教材は 2 段階（一時ファイル ID 取得 → DL）、課題添付は 1 段階。応答は `application/octet-stream` + `Content-Disposition: attachment;filename*=utf-8'ja'<percent-encoded>`。
4. **エラーも 200 で返る。** 不正 ID・不足パラメータ時は `status 200` / `<title>SystemError</title>`（`body.system-error-body`）の HTML。DL 失敗も `200 text/html`。**ステータスではなく `Content-Type` と `<title>` で判定**すること。
5. **セッション切れ = `opaqueredirect`（`status 0`）。** ただしログイン中でも `/` は `/lms/timetable` へリダイレクトするため、「opaqueredirect ⇒ 必ず AUTH_REQUIRED」とは限らない。Allowlist 上の正規 URL に限定して呼ぶ、または follow 再取得で最終 URL が `/login` かを確認する。
6. **GET でも副作用のあるエンドポイントがある**（`/lms/course/alldelete/<id>`、`/lms/timetable/log`、`/updateinfo/transition` 等）。Allowlist は明示列挙方式にする（§8）。

---

## 1. 共通

### ID 形式
- コース ID（`idnumber`）: `<年度>_<部局/区分コード>_<科目コード>_<クラス番号2桁>`
  - 例形式: `YYYY_00_NNNNN_01`（前期課程）, `YYYY_NNNN_FEN-XXNNNNN_01`（工学部等）, `YYYY_A0_ANNNNNN_02`（全学/その他）
  - 正規表現目安: `^\d{4}_[0-9A-Z]+_[0-9A-Za-z-]+_\d{2}$`
- 教材 ID / 課題 ID / テスト ID / アンケート ID: 数値（6 桁前後）。
- 教材ファイルの `objectName`: `YYYY/MM/DD/HH/<UUID>` 形式。

### 共通レイアウト
- 主要コンテンツは `#pageContents`（`#pageMain.page-main` 内）。サイドメニュー `.sidemenu-link`、ヘッダー通知 `#ctrl_menu_notification` / お知らせ `#ctrl_menu_info`。
- 共通 JS: `/js/common.js`, `/js/pages.js`, `/js/quillUtil.js`, `/js/quill.min.js`, `/js/katex.min.js`, jQuery 3.5.1。
- CSRF: hidden `input[name="_csrf"]`（Spring Security 方式）。POST フォームにのみ付与。課題提出フォームには `_cid` も存在。
- ヘッダー通知メニュー内のリンクは `/updateinfo/transition?idnumber=…&contentId=…&module=report|material&action=add|update|submit&…&url=<遷移先>&updateInfoId=…`。**既読化を伴う可能性が高いので Bridge からは叩かない**。遷移先は `url` パラメータ（例: `/lms/course/report/submission?...`, `/lms/course?idnumber=…#courseContent`）から直接得られる。

---

## 2. 時間割ページ

- URL: `GET /lms/timetable`
  - 年度・学期切替: `GET /lms/timetable?risyunen=<YYYY>&kikanCd=<code>`（`form#selectTimetable`、`select.condision-select` の change で submit）
  - `risyunen`: 年度（`select#nendo`）。`kikanCd`: 空=全期間（既定）, `0A`=S1, `0B`=S2, `0C`=A1, `0D`=A2, `0E`=W
  - `yobiCd`（1=月〜6=土）はスマホ表示用の曜日選択（クライアント側表示切替のみ）。`selectDisplayMode` は時間割/カレンダー表示切替。`/lms/timetable?selectToday=true` は「今日」表示。
- 時間割グリッド: `form#selectTimetable table.div-table.contents-detail`
  - ヘッダー行 `tr.div-table-header`、各時限行 `tr.div-table-data-row`（1〜7 時限、行順＝時限。先頭セル `.div-table-colomn-period` に「N時限」）
  - 曜日セル: `td.div-table-cell.<N>-yobicol`（N=1 月〜6 土）
  - コース要素: `div.timetable-course-top-btn[id="<COURSE_ID>"]`（**id 属性がそのまま idnumber**）
    - 科目名: `.timetable-course-top-btn > a.bold-txt`（`href="javascript:void(0)"`）
    - 担当教員: `.div-table-cell-detail > div > span`
    - 教室変更等: `.div-table-cell-info-utas`（例:「教室変更あり」）、緊急連絡: `.rishu-emergency-text`、クラス `emergency` 付与あり
- 曜日時限外（集中講義等）: 同じ form 内の `div.div-table.timetable-other-course`
  - 見出し `.timetable-other-course-header`（「集中コース等」）、各コース `div.div-table-cell-row > div.timetable-course-top-btn[id]`
- コースへの遷移: クリックで `GET /lms/timetable/log?idnumber=…&courseName=…`（アクセスログ記録）→ `location.href = "/lms/course?idnumber=" + id`。**Bridge は log を叩かず直接コース URL を取得すればよい**。
- **全履修コースの一覧は `/lms/task` の `select[name="selectedIdnumber"] option`（value=idnumber, text=科目名）が最も網羅的**（時間割に出ない前年度・その他コースも含む）。

---

## 3. 全コース横断の課題・テスト一覧（提出状況一覧）

- URL: `GET /lms/task`（タイトル「提出状況一覧」）。初期表示で全コース・全種別・全ステータスの行が返る（検証時 22 行）。
- 絞り込み: `form#onlineCourseForm`（`POST /lms/task`, `_csrf` 必須、jQuery ajax で `#task_list` を部分更新）
  - `selectedIdnumber`（空=すべて）, `selectedContentType`: `ALL|REPORT|EXAMINATION|SURVEY`
  - `selectedSubmitStatus`（checkbox 複数）: `UNSUBMIT`, `SUBMIT`, `SCORE`, `COMMENT`, `NOSUBMIT`
  - 読み取り目的の POST だが、Bridge では **GET の初期表示を取得してクライアント側でフィルタ**するのが安全。
- 行: `#taskList div.result_list_line`（`.sortBlock`）
  | 項目 | セレクタ |
  | :--- | :--- |
  | コース | `.tasklist-course a.link-txt[href="/lms/course?idnumber=<COURSE_ID>"]` > `span` |
  | 種別 | `.tasklist-contents`（テキスト: `課題` / `テスト` / `アンケート`） |
  | タイトル・詳細リンク | `.tasklist-title a.link-txt.title` > `span` |
  | 期間 | `.tasklist-deadline`：開始 `span:nth-child(1)`, `～`, 終了 `span.deadline`（`YYYY/MM/DD HH:mm`） |
  | 提出状況 | `.tasklist-status a.noSubmissionData`（テキスト `未提出`/`提出済` 等）＋ `div.contents-hidden.status`（`0`=未提出, `1`=提出済） |
  | 機械可読属性 | `a.noSubmissionData[data-idnumber][data-contentstype][data-contentid][data-nosubmissionflag]`（contentstype: `1`=課題, `2`=テスト, `3`=アンケート） |
- 詳細リンクの形式:
  - 課題: `/lms/course/report/submission?idnumber=<COURSE_ID>&reportId=<REPORT_ID>`
  - テスト: `/lms/course/examination/taketop?idnumber=<COURSE_ID>&examinationId=<TEST_ID>&answerStatus=0` ← **開始前画面（§7 参照、Bridge では開かない）**
  - アンケート: `/lms/course/surveys/take?idnumber=<COURSE_ID>&surveyId=<SURVEY_ID>`（回答画面）
- **状態変更**: 状況リンク `onclick="changeStatusPop(...)"` → ダイアログ →
  `POST /lms/task/changeNoSubmission`（提出不要/未提出の切替）。**禁止**。

---

## 4. コース詳細ページ

- URL: `GET /lms/course?idnumber=<COURSE_ID>`（`<title>`: `<科目名> | コーストップ`）
- 存在しない ID → `200` の SystemError ページ。
- セクションは `id` 付きブロック（`.block-title` を含む）。コースにより有無が変わる:
  `#message`（コース内メッセージ）, `#information`（お知らせ）, `#report`（課題）, `#courseContent` > `#materialTitle`/`#materialList`（教材）, `#examination`（テスト）, `#questionnaire`（アンケート）, `#discussion`（掲示板）, `#attendance`（出席）
- コースメタ: `h1.course-title-txt`（部局＋時間割コード＋科目名）, シラバスリンク `a#course_syllabus_link`。`form#courseTopForm` に `idnumber`, `rishunen`, `pid` 等。

### 4.1 お知らせ（別取得・GET）
- 一覧: `#information #informationList .course-result-list`
  - タイトル: `a.course-view-information-name[onclick="InfoDetailCourseTop(event,<INFO_ID>);"]`
  - 掲示期間: `.course-view-information-period > span`（開始, `.contents-time-to`, 終了）
- 詳細: `GET /lms/coursetop/information/listdetail?idnumber=<COURSE_ID>&informationId=<INFO_ID>`（`_csrf` 不要を確認。HTML 断片を返す）
  - ルート `#info_preview_coursetop`、`dl.contents-list > div.contents-detail > dt/dd`
  - ラベル: `タイトル`（`#osiraseTitle`）, `掲示日`, `発信者`, `内容`（`#topInofrmationDetailParts` ＋ Quill JSON）
  - 応答に `infoOpenError` 文字列を含む場合はエラー（公開期間外等）。
- ヘッダー/時間割の全体お知らせは別系統: `POST /lms/course/information/listdetail`（`form#informationDtl`, `_csrf` 必須）。

### 4.2 課題一覧
- `#report #reportList .sortReportBlock`（`div#direct_report_<REPORT_ID>.course-result-list`）
  | 項目 | セレクタ |
  | :--- | :--- |
  | タイトル・リンク | `a.course-view-report-name[href="/lms/course/report/submission?idnumber=…&reportId=…"]`（リンクなしの場合 `div`） |
  | 提出開始 | `.course-view-report-time-start.timeStart` |
  | 提出終了 | `.course-view-report-time-end.timeEnd` |
  | 再提出期限 | `.course-view-report-resubmission-deadline` |
  | 提出状況 | `.course-view-report-status a.noSubmissionData > em`（`未提出`, `期限内提出` 等） |
  | 操作メニュー | `.control-list-txt ul.control-menu a.control-menu-colomn`（同じ submission URL） |

### 4.3 教材（コースページ内インライン、詳細ページなし）
- 教材単位: `div.material[id="<MATERIAL_ID>"]` 内に
  - 見出し `div#direct_material_<MATERIAL_ID> h3`（教材タイトル）
  - 公開期間 `.contents-material-header-txt-public-period` ＋ `.contents-input-area > span`×2
  - 説明文 `div#materialContentsBodyEditor<N>`（Quill JSON、直前の `<script>`）
  - リソース行 `div#material<RESOURCE_ROW_ID>.course-result-list.materialCss`
- リソース行の 2 形態:
  1. **外部リンク**: `a.material-file-name[href="https://…"][target=_blank]`（Google スライド等）
  2. **UTOL ファイル**: `label.material-file-name.fileDownload`（`<a>` なし）と兄弟の非表示 span 群
     `span.fileName`（元ファイル名）, `span.objectName`（`YYYY/MM/DD/HH/<UUID>`）, `span.scanStatus`（`1`=正常, `9`=ウイルススキャン不可）, `span.resource_Id`, `span.openEndDate`, `input#dlMaterialId`（contentId）
  - 更新日: `.course-view-material-update`
- 横断一覧 `GET /lms/material`（「教材一覧」）: 行 `.sortBlock`、`.material-courseName a`, `.material-materialTitle a[href="/lms/course?idnumber=…#direct_material_<ID>"]`, `.resourceType`（hidden: `1`/`2`）, `.resourceTitle`, `.openPeriod`, `.openStatus`（hidden: `1`〜`3`）。ファイル DL 情報は含まない → 実 DL はコースページから。

### 4.4 テスト一覧
- `#examination div#direct_examination_<TEST_ID>.course-result-list`
  - 列: `.course-view-examination-name`（タイトル）, `.course-view-examination-period > span`×2（期間）, `.course-view-examination-submission-status em`（`未解答`, `提出済み`）, `.control-list-txt` 操作メニュー
  - **タイトル要素とリンク先で状態判別可能**（§7）。すべて `<a href>` の GET リンク（onclick / form POST ではない）。

### 4.5 アンケート・掲示板等
- `#questionnaire`: `/lms/course/surveys/take?idnumber=…&surveyId=…`（回答画面。状態変更は回答送信時と推測、Bridge では扱わない）。
- `#discussion`, `#attendance`: 存在のみ確認（未調査）。

---

## 5. 課題（レポート）詳細ページ

- URL: `GET /lms/course/report/submission?idnumber=<COURSE_ID>&reportId=<REPORT_ID>`（`<title>`: 課題提出）
- 構造: `h1.contents-title-txt` 下に `dl > div.contents-detail.contents-vertical > dt.contents-header + dd.contents-input-area`
  | ラベル (`dt`) | 内容 (`dd`) |
  | :--- | :--- |
  | タイトル | テキスト |
  | 内容 | `div#bodyEditor`（Quill JSON） |
  | 添付ファイル | `div > div.link-txt.downloadFile` ＋ 非表示 `div.fileName`, `div.objectName`, `div.scanStatus`（`.contents-hidden`） |
  | 提出期間 / 再提出期限 / 期間外提出 | テキスト |
  | AI利用範囲 | `div.inquiry-detail` |
- 提出エリア: `h2.report-submission-file-title-header-area`（成果物提出）以下、`form#reportSubmissionForm`
  - `POST /lms/course/report/submission`、hidden: `_cid`, `_csrf`, `_method=post`, `method=0`, `idnumber`, `reportId`, `personalId`, `dragAndDrop`、入力 `submissionTitle`、ファイル追加 `a.fileadd`
  - → **提出状況の表示は提出済みファイル一覧の有無で判断**（未提出課題のみ確認。提出済み課題の表示構造は未確認）。
- 埋め込み画像: 調査範囲（課題 14 件・全 44 コースのコースページ）で Quill `image` op・`<img>` は検出されず → **未確認**。

---

## 6. 添付ファイル DL 通信仕様（実測）

### 6.1 教材ファイル（2 段階・GET・CSRF 不要）
1. 一時ファイル ID 取得:
   `GET /lms/course/make/tempfile?fileName=<元ファイル名>&objectName=<objectName>&id=<resource_Id>&idnumber=<COURSE_ID>`
   → `200 text/plain`、本文は 20 桁英数の一時 ID（`objectName` とは別物）
2. ダウンロード:
   `GET /lms/course/material/setfiledown/<makeDownFileName(fileName)>?fileName=…&fileId=<一時ID>&idnumber=…&resourceId=…&screen=1&contentId=<dlMaterialId>&endDate=<openEndDate>`
   → `200`, `Content-Type: application/octet-stream`, `Content-Disposition: attachment;filename*=utf-8'ja'<RFC5987 percent-encoded>`, `Content-Length` あり、`Cache-Control: no-cache,no-store,…`
   - パス末尾のファイル名は `CommonUtil.makeDownFileName`: 空白（半角/全角）→`_`、`_` 連続を 1 つに、`encodeURI`、`#`→`%23`
   - `fileId` に `objectName` を直接渡す → `200` で本文 0 バイト。`fileId` のみ → `200 text/html`（エラー）。**一時 ID 必須**。
   - プレビュー: `/lms/course/material/setpreview/<name>`（同パラメータ）
   - `scanStatus == 9` は暗号化ファイル等でウイルスチェック不可（UI は確認ダイアログ表示）。
   - `Location` リダイレクトなし（直接 200）。

### 6.2 課題添付ファイル（1 段階・GET・CSRF 不要）
- `GET /lms/course/report/submission_download/<makeDownFileName(fileName)>?reportId=<REPORT_ID>&idnumber=<COURSE_ID>&downloadFileName=<元ファイル名>&objectName=<objectName>&downloadMode=`
  → `200 application/octet-stream`, `Content-Disposition: attachment;filename*=utf-8'ja'…`（教材と同形式）
- `reportId`/`idnumber` 欠落時は `200 text/html`（エラー）。
- プレビュー: `/lms/course/report/submission_preview/<name>`

### 6.3 埋め込み画像
- 実例なし（未確認）。静的画像 `/img/*` は未認証でも 200。

---

## 7. テスト画面の安全境界

| 状態 | コースページ上の表示 | リンク先 | Bridge 方針 |
| :--- | :--- | :--- | :--- |
| 受験済み（`提出済み`） | `a.course-view-examination-name` ＋ メニュー「結果表示」 | `GET /lms/course/examination/takeresult?idnumber=…&examinationId=…` | **安全（閲覧可）** |
| 未受験・受験可能（`未解答`） | `a.course-view-examination-name` ＋ メニュー「受験する」 | `GET /lms/course/examination/taketop?idnumber=…&examinationId=…`（提出状況一覧からは `&answerStatus=0` 付き） | **禁止（開かない）** |
| 未受験・期間終了 | `label.course-view-examination-name`（リンクなし）、メニューなし | なし | 概要（タイトル・期間）のみ |

- `taketop` は開始前画面と推測されるが、**GET だけで受験記録やタイマーが動くか否かは安全側に倒して検証していない**。`FORBIDDEN_ACTION` とする。
- コードレベルの判定条件:
  - 許可: パス `== /lms/course/examination/takeresult` かつ GET
  - 禁止: パスが `/lms/course/examination/` 配下で `takeresult` 以外（`taketop` ほか開始・解答・送信系すべて）
  - 一覧からの状態判定: `.course-view-examination-submission-status` が `提出済み`、またはメニュー文言「結果表示」
- 結果画面 `takeresult` 構造（`<title>` 解答結果確認, `h1.contents-header` テスト 解答結果確認）:
  - ヘッダー: `タイトル`, `学生証番号/(ユーザID)`（**個人情報、出力から除外すること**）, `ステータス`, `解答日時`
  - 設問ごと `div.block`: `.block-title-txt.questionNo`（番号）、`div.contents-detail.contents-vertical` 内の `div.contents-header` ラベル `タイトル` / `問題文`（`#examinationTextBodyEditor_<q>_<n>`＋Quill JSON）/ `解答内容`（`.contents-question-answer`）/ `正解` / `解説文`（`#explainTextBodyEditor_…`）/ `フィードバックコメント`、配点 `.scoreItem`
  - フォーム: `form#examinationTakeResultForm`（GET、入力なし）。戻るボタンのみ。
- 受験中の localStorage キー `<personalId>_examination`、`survey_etdate_<personalId>` が使われる（クライアント側の状態保存）。

---

## 8. セッション切れ・エラー挙動

### 未認証（Cookie なし / セッション切れ）
| リクエスト | 結果 |
| :--- | :--- |
| `/lms/*` 全般（timetable, task, course, coursetop/information/listdetail, make/tempfile, report/submission_download）を `redirect: "manual"` | `type: "opaqueredirect"`, `status: 0`（`X-Requested-With: XMLHttpRequest` 付きでも同じ） |
| 同上を follow | 最終 URL `https://utol.ecc.u-tokyo.ac.jp/login`, `status 200`, `redirected: true`（タイトル `UTOL login`） |
| `/img/*`, `/js/*` | 未認証でも 200 |

- ログイン画面: `POST /login`（`_csrf`, `username`, `password`）、SSO 導線 `/saml/login?disco=true`。
- **ログイン中でも opaqueredirect になる URL**: `/`（→ `/lms/timetable`）。他にも正規化リダイレクトがあり得るため、opaqueredirect 時は「follow で再取得 → `new URL(res.url).pathname === "/login"` なら `AUTH_REQUIRED`」の 2 段判定が堅い。

### 認証済みエラー
- 不正 ID / 不足パラメータ: `200`, `<title>SystemError</title>`, `body.system-error-body`, `th.system-error-title-txt`, `a#backlink[href="/lms/timetable"]` → `NOT_FOUND` 等にマップ。
- 存在しないパス: `404`（本文 131 バイト）。
- DL 系の失敗: `200 text/html` または 0 バイト → `Content-Type` が `application/octet-stream` 以外なら失敗扱い。

---

## 9. Read-Only Allowlist 案（GET のみ）

| パス | 用途 |
| :--- | :--- |
| `/lms/timetable`（`risyunen`, `kikanCd`） | 時間割 |
| `/lms/task` | 課題・テスト横断一覧（GET 初期表示のみ） |
| `/lms/material` | 教材横断一覧 |
| `/lms/course`（`idnumber`） | コーストップ |
| `/lms/coursetop/information/listdetail`（`idnumber`, `informationId`） | お知らせ詳細 |
| `/lms/course/report/submission`（`idnumber`, `reportId`）**GET のみ** | 課題詳細 |
| `/lms/course/report/submission_download/*` | 課題添付 DL |
| `/lms/course/make/tempfile` | 教材 DL の一時 ID 取得（サーバー側に一時ファイル生成の副作用あり・許容） |
| `/lms/course/material/setfiledown/*` | 教材 DL |
| `/lms/course/examination/takeresult`（`idnumber`, `examinationId`） | 受験済みテスト結果 |

### 明示的に禁止するもの（GET 含む）
- 全 `POST`（`/lms/course/report/submission`, `/lms/task`, `/lms/task/changeNoSubmission`, `/lms/coursetop/enrollpaticipant`, `/lms/coursetop/unenrolment`, `/consent/consent/check`, `/login` ほか）
- `/lms/course/alldelete/*`（**jQuery の既定 GET で削除系処理**を呼んでいる）
- `/lms/course/examination/*`（`takeresult` 以外。特に `taketop`）
- `/lms/course/surveys/take`（アンケート回答画面）
- `/lms/timetable/log`（アクセスログ記録）、`/updateinfo/transition`（通知既読化の可能性）
- `/lms/course/settings/*`（mail / slack / line 通知設定）、`/common/settings`, `/logout`

---

## 10. 他拡張機能による DOM 改変（画面 DOM と生 HTML の差分）

時間割・コースページで、生 HTML に無く画面 DOM にのみ存在したクラス:

| クラス / 要素 | 出所 | 備考 |
| :--- | :--- | :--- |
| `a.task`, `a.task.nearest`（時間割セル `.div-table-cell-detail` 内） | 他拡張（UTOL PLUS 系） | 課題名＋締切を時間割に注入 |
| `li.header-return-to-time-table`, `img.discardButton`, `img.icon`（ヘッダー通知）, `div.sidemenu-close` | 他拡張 | ヘッダー/通知 UI |
| `.ql-container`, `.ql-editor`, `.ql-snow`, `.ql-disabled`, `.ql-blank`, `.ql-size-large` | UTOL 自身の Quill 描画 | 生 HTML では空 div ＋ JSON |

- 調査時の Chrome では本リポジトリの `utolpp-*` クラスは検出されなかった（本拡張は未読み込みだった可能性）。
- **パーサーは生 HTML（`fetch` 結果）のみを対象とし、上記クラスに依存しないこと。** `utol_read_active_tab` で画面 DOM を読む場合は `a.task`, `.discardButton` 等の注入要素を除外する。

---

## 11. 未確認・要追加調査

- 埋め込み画像（Quill `image` op / `<img>`）の URL パターンと認証要否 — 実例なし
- 提出済み課題の詳細ページでの提出物一覧・採点・フィードバック表示構造
- `taketop`（未受験テストの開始前画面）の実構造 — 安全のため未取得
- アンケート、掲示板（`#discussion`）、出席（`#attendance`）、コース内メッセージ（`#message`）の詳細
- 時間割の「カレンダー」表示モード（`selectDisplayMode`）
- 数式（Quill `formula` op）の実例 — 検出なし
