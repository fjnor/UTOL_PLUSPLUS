# UTOL_PLUSPLUS (UTOL++ / UTOL Plus Plus)

東京大学の LMS である **UTOL** (`utol.ecc.u-tokyo.ac.jp`) の使い勝手を向上させる Chrome 拡張機能（Manifest V3）です。  
**UTOL PLUS** との併用も想定して作られています。

A Chrome extension (Manifest V3) that enhances **UTOL** (`utol.ecc.u-tokyo.ac.jp`), the Learning Management System of the University of Tokyo. Also known as **UTOL++** or **UTOL Plus Plus**, and designed to work smoothly alongside **UTOL PLUS**.

---

## 主な機能 / Features

### 1. 時間割に各時限の開始・終了時刻を表示 / Period Start & End Times on Timetable
時間割ページ（`/lms/timetable`）左端の時限列（1限〜7限）に、各時限の開始・終了時刻を表示します。

Displays the start and end times for periods 1 through 7 in the left column of the timetable page (`/lms/timetable`):

| 時限 / Period | 時間 / Time |
| :---: | :---: |
| 1 | 8:30 – 10:15 |
| 2 | 10:25 – 12:10 |
| 3 | 13:00 – 14:45 |
| 4 | 14:55 – 16:40 |
| 5 | 16:50 – 18:35 |
| 6 | 18:45 – 20:30 |
| 7 | 20:40 – 22:25 |

### 2. ヘッダーへのナビゲーションボタン追加 / Quick Navigation Header Buttons
- **コース検索ボタン**: 時間割ページ・コース検索ページのヘッダー右端に、コース検索（`/course/search`）へ移動する虫眼鏡ボタンを追加します。
- **時間割へ戻るボタン・通知メニュー**: コース検索ページに時間割ページのヘッダーボタン群を複製し、時間割（`/lms/timetable`）へ戻るカレンダーボタンを追加します。

Adds a Course Search (magnifying glass) button to the header on both the timetable and course search pages, and brings the timetable header controls (including a calendar button back to `/lms/timetable`) to the course search page.

### 3. 科目ごとのメモ・TODO 機能 / Per-Course Memo & TODO
- **時間割ページでのインライン編集**: 各科目セル右上の編集アイコン（ホバー時に表示）またはメモカードをクリックしてメモを編集できます（`Ctrl+Enter` / `Cmd+Enter` で保存、`Esc` でキャンセル）。
- **科目ページでの自動保存メモ**: 科目ページ（`/lms/course?...`）のヘッダーにメモ欄を追加します。入力後の自動保存・フォーカスアウト保存・`Ctrl+Enter` / `Cmd+Enter` 保存・クリアに対応しています。
- **リアルタイム同期**: `chrome.storage.sync` を使用し、同一科目の別コマ・別タブ・同じ Chrome アカウントの別端末間で自動同期されます。
- **UTOL PLUS との併用対応**: 時間割セル内では UTOL PLUS の課題カードの直上にメモを表示します。

Add personal memos/TODOs per course directly on the timetable and course pages. Memos are automatically synced across tabs, duplicate course slots, and devices via `chrome.storage.sync`.

---

## インストール方法 / Installation

現在 Chrome ウェブストアには未公開のため、デベロッパーモードで読み込んで使用します。  
Currently distributed as an unpacked extension:

1. このリポジトリをクローンまたは ZIP でダウンロードします。  
   Clone this repository or download it as a ZIP archive:
   ```bash
   git clone https://github.com/fjnor/UTOL_PLUSPLUS.git
   ```
2. Chrome（または Chromium 系ブラウザ）で `chrome://extensions/` を開きます。  
   Open `chrome://extensions/` in Chrome (or any Chromium-based browser).
3. 右上の **「デベロッパー モード」**（Developer mode）を有効にします。
4. **「パッケージ化されていない拡張機能を読み込む」**（Load unpacked）をクリックし、ダウンロードした `UTOL_PLUSPLUS` フォルダを選択します。

---

## 権限とプライバシー / Permissions & Privacy

- **`storage`**: 科目ごとのメモを `chrome.storage.sync` に保存・同期するためにのみ使用します。
- **動作対象**: `https://utol.ecc.u-tokyo.ac.jp/` 配下の時間割・コース検索・科目ページのみで動作します。
- 外部サーバーへのデータ送信は行いません。

Only requests the `storage` permission to save and sync course memos via `chrome.storage.sync`, and only runs on specific UTOL pages. No data is sent to any external server.

---

## クレジット / Credits

- Magnifying Glass icon: [Universalicons](https://www.svgrepo.com/svg/110993/magnifying-glass) via SVG Repo (SVG Repo License, modified fill color)
- Calendar icon: [Solar Icons (Solar Bold Icons)](https://www.svgrepo.com/svg/525711/calendar) via SVG Repo ([CC BY](https://www.svgrepo.com/page/licensing/#CC%20Attribution), modified fill color)

---

## ライセンス / License

このプロジェクトは [MIT License](./LICENSE) の下で公開されています（一部アイコンは上記 Credits のライセンスに従います）。
