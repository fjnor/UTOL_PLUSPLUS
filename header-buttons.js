(async () => {
	// 虫眼鏡アイコン
	// "Magnifying Glass" (Universalicons) https://www.svgrepo.com/svg/110993/magnifying-glass
	// License: SVG Repo License https://www.svgrepo.com/page/licensing/#SVG%20Repo
	// 変更点: 塗りの色を #333 に変更
	const SEARCH_ICON = `<svg viewBox="0 0 37.166 37.166" width="24" height="24" style="display:block;" fill="#333"><path d="M35.829,32.045l-6.833-6.833c-0.513-0.513-1.167-0.788-1.836-0.853c2.06-2.567,3.298-5.819,3.298-9.359 c0-8.271-6.729-15-15-15c-8.271,0-15,6.729-15,15c0,8.271,6.729,15,15,15c3.121,0,6.021-0.96,8.424-2.598 c0.018,0.744,0.305,1.482,0.872,2.052l6.833,6.833c0.585,0.586,1.354,0.879,2.121,0.879s1.536-0.293,2.121-0.879 C37.001,35.116,37.001,33.217,35.829,32.045z M15.458,25c-5.514,0-10-4.484-10-10c0-5.514,4.486-10,10-10c5.514,0,10,4.486,10,10 C25.458,20.516,20.972,25,15.458,25z"/></svg>`;
	// カレンダーアイコン（時間割ページで UTOL PLUS が使っているものと同じ図形）
	// "Calendar" by Solar Icons (Solar Bold Icons) https://www.svgrepo.com/svg/525711/calendar
	// License: CC Attribution (CC BY) https://www.svgrepo.com/page/licensing/#CC%20Attribution
	// 変更点: 塗りの色を #27251f に変更
	// ほかのヘッダーアイコンと同じく <img class="header-img"> で表示するので data URI にする
	const CALENDAR_ICON =
		"data:image/svg+xml," +
		encodeURIComponent(
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path d="M7.75 2.5C7.75 2.08579 7.41421 1.75 7 1.75C6.58579 1.75 6.25 2.08579 6.25 2.5V4.07926C4.81067 4.19451 3.86577 4.47737 3.17157 5.17157C2.47737 5.86577 2.19451 6.81067 2.07926 8.25H21.9207C21.8055 6.81067 21.5226 5.86577 20.8284 5.17157C20.1342 4.47737 19.1893 4.19451 17.75 4.07926V2.5C17.75 2.08579 17.4142 1.75 17 1.75C16.5858 1.75 16.25 2.08579 16.25 2.5V4.0129C15.5847 4 14.839 4 14 4H10C9.16097 4 8.41527 4 7.75 4.0129V2.5Z" fill="#27251f"/><path fill-rule="evenodd" clip-rule="evenodd" d="M2 12C2 11.161 2 10.4153 2.0129 9.75H21.9871C22 10.4153 22 11.161 22 12V14C22 17.7712 22 19.6569 20.8284 20.8284C19.6569 22 17.7712 22 14 22H10C6.22876 22 4.34315 22 3.17157 20.8284C2 19.6569 2 17.7712 2 14V12ZM17 14C17.5523 14 18 13.5523 18 13C18 12.4477 17.5523 12 17 12C16.4477 12 16 12.4477 16 13C16 13.5523 16.4477 14 17 14ZM17 18C17.5523 18 18 17.5523 18 17C18 16.4477 17.5523 16 17 16C16.4477 16 16 16.4477 16 17C16 17.5523 16.4477 18 17 18ZM13 13C13 13.5523 12.5523 14 12 14C11.4477 14 11 13.5523 11 13C11 12.4477 11.4477 12 12 12C12.5523 12 13 12.4477 13 13ZM13 17C13 17.5523 12.5523 18 12 18C11.4477 18 11 17.5523 11 17C11 16.4477 11.4477 16 12 16C12.5523 16 13 16.4477 13 17ZM7 14C7.55228 14 8 13.5523 8 13C8 12.4477 7.55228 12 7 12C6.44772 12 6 12.4477 6 13C6 13.5523 6.44772 14 7 14ZM7 18C7.55228 18 8 17.5523 8 17C8 16.4477 7.55228 16 7 16C6.44772 16 6 16.4477 6 17C6 17.5523 6.44772 18 7 18Z" fill="#27251f"/></svg>`,
		);

	// UTOL の common.js は読み込み時に .btnControl へ直接バインドしているので、
	// 後から挿入したボタンの開閉はこちらで実装する
	function addMenuToggle(btn) {
		btn.addEventListener("click", (e) => {
			e.preventDefault();
			const menuId = btn.id.replace("ctrl_btn", "ctrl_menu");
			document.querySelectorAll(".control-menu").forEach((m) => {
				if (m.id !== menuId) m.style.display = "none";
			});
			const menu = document.getElementById(menuId);
			if (!menu) return;
			menu.style.display = getComputedStyle(menu).display === "none" ? "block" : "none";
		});
	}

	// ヘッダーのアイコン列（ul.page-head-notification-area）に入れる li を作る
	function createHeaderItem(className, marginTop, html) {
		const li = document.createElement("li");
		li.className = className;
		li.style.cssText = `float:left; margin:${marginTop}px 10px 0; list-style:none;`;
		li.innerHTML = html;
		return li;
	}

	// 時間割ページで UTOL PLUS が置いているカレンダーボタンと同じ作り
	function createTimetableButton() {
		return createHeaderItem(
			"header-return-to-time-table",
			6,
			`<a class="btn-header-info" href="/lms/timetable"><img class="header-img" src="${CALENDAR_ICON}" title="時間割" alt="時間割"></a>`,
		);
	}

	function createSearchButton() {
		// li の margin-top と a の padding-top で、他のアイコンと縦の中心をそろえる
		return createHeaderItem(
			"header-course-search",
			5,
			`<a class="btn-header-info" href="/course/search" title="コース検索" style="display:inline-block; padding-top:3px;">${SEARCH_ICON}</a>`,
		);
	}

	// コース検索ページには .btn-left が無いので、時間割ページから取ってきて挿入する。
	// 時間割ページのカレンダーボタンは UTOL PLUS がブラウザ上で足すもので、取ってきた HTML には無いので、ここで先頭に足す
	async function copyTimetableButtons(head) {
		const hamburger = head.querySelector(".hamburger-icon");
		if (!hamburger) return;
		// 通信エラーや、ログイン切れで別ドメインのログイン画面へリダイレクトされたときは fetch が例外を投げる。
		// 拡張機能のエラーとして残さず、何もせずに終える
		let html;
		try {
			const res = await fetch("/lms/timetable", { credentials: "same-origin" });
			if (!res.ok) return;
			html = await res.text();
		} catch {
			return;
		}
		const doc = new DOMParser().parseFromString(html, "text/html");
		const left = doc.querySelector("#page_head .btn-left");
		if (!left) return;
		const newLeft = document.importNode(left, true);
		newLeft.querySelector("ul.page-head-notification-area")?.prepend(createTimetableButton());
		hamburger.after(newLeft);
		const notificationMenu = doc.querySelector("#ctrl_menu_notification");
		if (notificationMenu) newLeft.after(document.importNode(notificationMenu, true));
		newLeft.querySelectorAll(".btnControl").forEach(addMenuToggle);
	}

	const head = document.querySelector("#page_head");
	if (!head) return;

	// 時間割ページにはもともと .btn-left があるので、複製はコース検索ページでだけ起きる
	if (!head.querySelector(".btn-left")) await copyTimetableButtons(head);

	const ul = head.querySelector(".btn-left ul.page-head-notification-area");
	if (!ul || ul.querySelector(".header-course-search")) return;

	// 通知ベルの右、一番外側に置く。他の拡張機能が後からボタンを追加しても一番外側を保つ
	const searchButton = createSearchButton();
	const keepSearchButtonLast = () => {
		if (ul.lastElementChild !== searchButton) ul.appendChild(searchButton);
	};
	keepSearchButtonLast();
	new MutationObserver(keepSearchButtonLast).observe(ul, { childList: true });
})();
