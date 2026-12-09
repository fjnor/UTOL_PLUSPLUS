(() => {
	const KEY_PREFIX = "memo:";
	const EDIT_ICON = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14.3 4.3L15.8 2.8a2.6 2.6 0 0 1 3.68 0l1.72 1.72a2.6 2.6 0 0 1 0 3.68L19.7 9.7 14.3 4.3z"/><path d="M13.2 5.4l5.4 5.4-8.6 8.6c-.6.6-1.4 1-2.2 1.2l-4 1c-.9.2-1.6-.5-1.4-1.4l1-4c.2-.8.6-1.6 1.2-2.2l8.6-8.6z"/></svg>`;
	const STORAGE = chrome.storage.sync;

	const storageKey = (courseId) => KEY_PREFIX + courseId;
	const normalizeMemo = (text) => (text.trim() ? text : "");
	const errorMessage = (err) =>
		/QUOTA/i.test(err?.message) ? "容量上限を超えています" : "保存に失敗しました";

	function h(tag, props = {}, ...children) {
		const el = Object.assign(document.createElement(tag), props);
		if (children.length) el.append(...children);
		return el;
	}

	async function getMemos(courseIds) {
		const keys = [...new Set(courseIds)].map(storageKey);
		if (keys.length === 0) return {};
		const raw = await STORAGE.get(keys);
		const result = {};
		for (const id of courseIds) {
			const val = raw[storageKey(id)];
			if (typeof val === "string") result[id] = val;
		}
		return result;
	}

	async function saveMemo(courseId, text) {
		const key = storageKey(courseId);
		if (!text.trim()) {
			await STORAGE.remove(key);
		} else {
			await STORAGE.set({ [key]: text });
		}
	}

	// =========================================================
	// 時間割ページ (/lms/timetable)
	// =========================================================
	async function initTimetablePage() {
		const courseHeaders = document.querySelectorAll(".timetable-course-top-btn[id]");
		if (courseHeaders.length === 0) return;

		const widgetsByCourse = new Map();

		for (const header of courseHeaders) {
			const courseId = header.id;
			const courseItem = header.parentElement;
			const detail = header.nextElementSibling?.classList.contains("div-table-cell-detail")
				? header.nextElementSibling
				: courseItem?.querySelector(".div-table-cell-detail");
			if (!courseId || !courseItem || !detail || header.querySelector(".utolpp-memo-trigger")) {
				continue;
			}

			courseItem.classList.add("utolpp-course-item");
			header.classList.add("utolpp-has-memo-btn");

			let mounted = null;
			let currentText = "";
			let editing = false;

			function showNode(node) {
				if (mounted) mounted.remove();
				mounted = node;
				// UTOL PLUS の課題カード (a.task) があれば常にその直前に置く
				if (node) detail.insertBefore(node, detail.querySelector("a.task"));
			}

			function renderView(text) {
				currentText = text;
				editing = false;
				courseItem.classList.remove("utolpp-editing");
				if (!text.trim()) {
					showNode(null);
					return;
				}
				const card = h("div", {
					className: "utolpp-memo-card",
					title: "クリックしてメモを編集",
					textContent: text,
				});
				card.addEventListener("click", (e) => {
					e.stopPropagation();
					openEditor();
				});
				showNode(card);
			}

			function openEditor() {
				if (editing) return;
				editing = true;
				courseItem.classList.add("utolpp-editing");

				const textarea = h("textarea", {
					className: "utolpp-memo-textarea",
					placeholder: "メモ・TODO... (Ctrl+Enter で保存)",
					value: currentText,
				});
				const errorEl = h("div", { className: "utolpp-memo-error" });
				errorEl.setAttribute("role", "alert");

				let busy = false;
				const runSave = async (raw) => {
					if (busy) return;
					const normalized = normalizeMemo(raw);
					if (normalized === currentText) {
						renderView(currentText);
						return;
					}
					busy = true;
					try {
						await saveMemo(courseId, normalized);
						renderView(normalized);
					} catch (err) {
						errorEl.textContent = errorMessage(err);
					} finally {
						busy = false;
					}
				};

				const saveBtn = h("button", {
					type: "button",
					className: "utolpp-memo-btn utolpp-memo-btn-save",
					textContent: "保存",
				});
				const cancelBtn = h("button", {
					type: "button",
					className: "utolpp-memo-btn",
					textContent: "キャンセル",
				});
				saveBtn.addEventListener("click", () => runSave(textarea.value));
				cancelBtn.addEventListener("click", () => renderView(currentText));

				const actions = h("div", { className: "utolpp-memo-actions" }, saveBtn, cancelBtn);
				if (currentText.trim()) {
					const deleteBtn = h("button", {
						type: "button",
						className: "utolpp-memo-btn utolpp-memo-btn-delete",
						textContent: "削除",
					});
					deleteBtn.addEventListener("click", () => runSave(""));
					actions.appendChild(deleteBtn);
				}

				textarea.addEventListener("input", () => {
					errorEl.textContent = "";
				});
				textarea.addEventListener("keydown", (e) => {
					if (e.isComposing) return;
					if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
						e.preventDefault();
						runSave(textarea.value);
					} else if (e.key === "Escape") {
						e.preventDefault();
						renderView(currentText);
					}
				});

				const editor = h("div", { className: "utolpp-memo-editor" }, textarea, actions, errorEl);
				editor.addEventListener("click", (e) => e.stopPropagation());
				showNode(editor);
				textarea.focus();
				textarea.setSelectionRange(textarea.value.length, textarea.value.length);
			}

			const trigger = h("button", {
				type: "button",
				className: "utolpp-memo-trigger",
				title: "メモを編集",
				innerHTML: EDIT_ICON,
			});
			trigger.setAttribute("aria-label", "メモを編集");
			// 編集ボタンを押しても科目ページへ遷移しないよう、科目ヘッダーへのイベント伝播を止める
			trigger.addEventListener("mousedown", (e) => e.stopPropagation());
			trigger.addEventListener("click", (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (editing) renderView(currentText);
				else openEditor();
			});

			header.appendChild(trigger);

			const list = widgetsByCourse.get(courseId) ?? [];
			list.push({
				update(nextText) {
					if (editing) currentText = nextText;
					else if (nextText !== currentText) renderView(nextText);
				},
			});
			widgetsByCourse.set(courseId, list);
		}

		// 他タブや同一科目の別コマとの変更を同期する
		chrome.storage.onChanged.addListener((changes, area) => {
			if (area !== "sync") return;
			for (const [key, change] of Object.entries(changes)) {
				if (!key.startsWith(KEY_PREFIX)) continue;
				const widgets = widgetsByCourse.get(key.slice(KEY_PREFIX.length));
				if (!widgets) continue;
				const nextText = typeof change.newValue === "string" ? change.newValue : "";
				for (const w of widgets) w.update(nextText);
			}
		});

		const memos = await getMemos([...widgetsByCourse.keys()]);
		for (const [courseId, widgets] of widgetsByCourse) {
			if (memos[courseId]) {
				for (const w of widgets) w.update(memos[courseId]);
			}
		}
	}

	// =========================================================
	// 科目ページ (/lms/course?idnumber=...)
	// =========================================================
	async function initCoursePage() {
		const courseId = new URLSearchParams(location.search).get("idnumber");
		const titleHeader = document.querySelector(".course-title-header");
		if (!courseId || !titleHeader || titleHeader.querySelector(".utolpp-course-memo-inline")) {
			return;
		}

		const title = h("div", {
			className: "utolpp-course-memo-title",
			innerHTML: `${EDIT_ICON}<span>メモ</span>`,
		});
		const status = h("span", { className: "utolpp-course-memo-status" });
		const clearBtn = h("button", {
			type: "button",
			className: "utolpp-course-memo-clear",
			title: "メモをクリア",
			textContent: "クリア",
			hidden: true,
		});
		const meta = h("div", { className: "utolpp-course-memo-meta" }, status, clearBtn);
		const headerRow = h("div", { className: "utolpp-course-memo-header" }, title, meta);
		const textarea = h("textarea", {
			className: "utolpp-memo-textarea utolpp-course-memo-textarea",
			placeholder: "時間割に表示するメモ・TODO...",
		});
		const box = h("div", { className: "utolpp-course-memo-box" }, headerRow, textarea);
		const inlineWrap = h("div", { className: "utolpp-course-memo-inline" }, box);

		titleHeader.classList.add("utolpp-course-title-header");
		const titleArea = titleHeader.querySelector(".course-view-header-title-area");
		if (titleArea) titleArea.after(inlineWrap);
		else titleHeader.appendChild(inlineWrap);

		let committedText = "";
		let dirty = false;
		let saveSeq = 0;
		let timer = null;

		function setStatus(text, isError = false) {
			status.classList.toggle("is-error", isError);
			status.textContent = text;
		}

		async function flush() {
			clearTimeout(timer);
			timer = null;
			const normalized = normalizeMemo(textarea.value);
			if (normalized === committedText) {
				dirty = false;
				setStatus(committedText ? "保存済み" : "");
				return;
			}
			const seq = ++saveSeq;
			committedText = normalized;
			setStatus("保存中...");
			try {
				await saveMemo(courseId, normalized);
				if (seq === saveSeq && normalizeMemo(textarea.value) === normalized) {
					dirty = false;
					setStatus(normalized ? "保存済み" : "");
					clearBtn.hidden = !normalized;
				}
			} catch (err) {
				if (seq === saveSeq) {
					committedText = null;
					setStatus(errorMessage(err), true);
				}
			}
		}

		textarea.addEventListener("input", () => {
			dirty = true;
			setStatus("未保存...");
			clearBtn.hidden = !textarea.value.trim();
			clearTimeout(timer);
			timer = setTimeout(flush, 800);
		});
		textarea.addEventListener("blur", () => {
			if (dirty) flush();
		});
		textarea.addEventListener("keydown", (e) => {
			if (e.isComposing) return;
			if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
				e.preventDefault();
				flush();
			}
		});
		clearBtn.addEventListener("click", () => {
			textarea.value = "";
			clearBtn.hidden = true;
			dirty = true;
			flush();
		});
		window.addEventListener("pagehide", () => {
			if (dirty) flush();
		});

		const key = storageKey(courseId);
		chrome.storage.onChanged.addListener((changes, area) => {
			if (area !== "sync" || !(key in changes)) return;
			const nextText = typeof changes[key].newValue === "string" ? changes[key].newValue : "";
			// 別タブに切り替えても activeElement はテキストエリアのまま残るので、
			// ページ自体にフォーカスがあるときだけ入力中とみなす
			const typing = document.hasFocus() && document.activeElement === textarea;
			if (!dirty && !typing) {
				committedText = nextText;
				textarea.value = nextText;
				clearBtn.hidden = !nextText.trim();
				setStatus(nextText ? "保存済み" : "");
			}
		});

		const memos = await getMemos([courseId]);
		const initial = memos[courseId] ?? "";
		if (!dirty) {
			committedText = initial;
			textarea.value = initial;
			clearBtn.hidden = !initial.trim();
			setStatus(initial ? "保存済み" : "");
		}
	}

	if (location.pathname.startsWith("/lms/timetable")) {
		initTimetablePage();
	} else if (location.pathname === "/lms/course") {
		initCoursePage();
	}
})();
