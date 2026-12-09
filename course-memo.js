(() => {
	const KEY_PREFIX = "memo:";
	const EDIT_ICON = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14.3 4.3L15.8 2.8a2.6 2.6 0 0 1 3.68 0l1.72 1.72a2.6 2.6 0 0 1 0 3.68L19.7 9.7 14.3 4.3z"/><path d="M13.2 5.4l5.4 5.4-8.6 8.6c-.6.6-1.4 1-2.2 1.2l-4 1c-.9.2-1.6-.5-1.4-1.4l1-4c.2-.8.6-1.6 1.2-2.2l8.6-8.6z"/></svg>`;

	const STORAGE = chrome.storage.sync;
	const STORAGE_AREA = "sync";
	const MAX_ITEM_BYTES = STORAGE.QUOTA_BYTES_PER_ITEM ?? 8192;
	const textEncoder = new TextEncoder();

	const storageKey = (courseId) => `${KEY_PREFIX}${courseId}`;

	function autoResize(textarea) {
		textarea.style.height = "auto";
		const borderHeight = textarea.offsetHeight - textarea.clientHeight;
		textarea.style.height = `${textarea.scrollHeight + borderHeight}px`;
	}

	function estimateItemBytes(key, value) {
		return textEncoder.encode(key).length + textEncoder.encode(JSON.stringify(value)).length;
	}

	function formatStorageError(err) {
		const msg = err?.message || "";
		if (msg.includes("QUOTA_BYTES_PER_ITEM")) {
			return "メモが長すぎます（1科目あたり約8KBまで）";
		}
		if (msg.includes("QUOTA_BYTES")) {
			return "同期ストレージの容量上限（約100KB）に達しました";
		}
		if (msg.includes("MAX_ITEMS")) {
			return "保存できる科目数の上限に達しました";
		}
		if (msg.includes("MAX_WRITE_OPERATIONS")) {
			return "保存回数の一時上限に達しました。少し待ってから再試行してください";
		}
		return msg || "保存に失敗しました";
	}

	async function migrateLocalMemos() {
		try {
			const allLocal = await chrome.storage.local.get(null);
			const localEntries = Object.entries(allLocal).filter(([key]) =>
				key.startsWith(KEY_PREFIX),
			);
			if (localEntries.length === 0) return;

			const localKeys = localEntries.map(([key]) => key);
			const existingSync = await STORAGE.get(localKeys);
			const keysToRemove = [];

			for (const [key, val] of localEntries) {
				if (typeof val !== "string" || val.trim() === "") {
					keysToRemove.push(key);
					continue;
				}
				if (typeof existingSync[key] === "string" && existingSync[key].trim() !== "") {
					keysToRemove.push(key);
					continue;
				}
				if (estimateItemBytes(key, val) <= MAX_ITEM_BYTES) {
					try {
						await STORAGE.set({ [key]: val });
						keysToRemove.push(key);
					} catch {
						// Leave unmigrated in local so nothing is lost
					}
				}
			}

			if (keysToRemove.length > 0) {
				await chrome.storage.local.remove(keysToRemove);
			}
		} catch {
			// Migration failure must not block page initialization
		}
	}

	async function getMemos(courseIds) {
		const uniqueKeys = [...new Set(courseIds)].map(storageKey);
		if (uniqueKeys.length === 0) return {};
		const raw = await STORAGE.get(uniqueKeys);
		const result = {};
		for (const id of courseIds) {
			const val = raw[storageKey(id)];
			if (typeof val === "string") result[id] = val;
		}
		return result;
	}

	async function saveMemo(courseId, text) {
		const key = storageKey(courseId);
		if (text.trim() === "") {
			try {
				await STORAGE.remove(key);
			} catch (err) {
				throw new Error(formatStorageError(err));
			}
			return;
		}
		if (estimateItemBytes(key, text) > MAX_ITEM_BYTES) {
			throw new Error("メモが長すぎます（1科目あたり約8KBまで）");
		}
		try {
			await STORAGE.set({ [key]: text });
		} catch (err) {
			throw new Error(formatStorageError(err));
		}
	}

	// =========================================================
	// Timetable page (/lms/timetable)
	// =========================================================
	async function initTimetablePage() {
		const courseHeaders = Array.from(
			document.querySelectorAll(".timetable-course-top-btn[id]"),
		);
		if (courseHeaders.length === 0) return;

		const courseIds = courseHeaders.map((el) => el.id).filter(Boolean);
		await migrateLocalMemos();
		const memos = await getMemos(courseIds);

		/** @type {Map<string, Array<{ render: (text: string) => void, isEditing: () => boolean }>>} */
		const widgetsByCourse = new Map();

		for (const header of courseHeaders) {
			const courseId = header.id;
			if (!courseId) continue;

			const detail =
				header.nextElementSibling?.classList.contains("div-table-cell-detail")
					? header.nextElementSibling
					: header.parentElement?.querySelector(".div-table-cell-detail");
			if (!detail) continue;

			if (header.querySelector(".utolpp-memo-trigger")) continue;

			const courseItem = header.parentElement;
			if (!courseItem) continue;

			courseItem.classList.add("utolpp-course-item");
			header.classList.add("utolpp-has-memo-btn");

			const trigger = document.createElement("button");
			trigger.type = "button";
			trigger.className = "utolpp-memo-trigger";
			trigger.title = "メモを編集";
			trigger.setAttribute("aria-label", "メモを編集");
			trigger.innerHTML = EDIT_ICON;

			const slot = document.createElement("div");
			slot.className = "utolpp-memo-slot";
			detail.appendChild(slot);

			let currentText = memos[courseId] ?? "";
			let editing = false;

			function renderView(text) {
				currentText = text;
				editing = false;
				courseItem.classList.remove("utolpp-editing");
				slot.replaceChildren();

				if (text.trim() === "") return;

				const card = document.createElement("div");
				card.className = "utolpp-memo-card";
				card.title = "クリックしてメモを編集";
				card.textContent = text;
				card.addEventListener("click", (e) => {
					e.stopPropagation();
					openEditor();
				});
				slot.appendChild(card);
			}

			function openEditor() {
				if (editing) return;
				editing = true;
				courseItem.classList.add("utolpp-editing");
				slot.replaceChildren();

				const editor = document.createElement("div");
				editor.className = "utolpp-memo-editor";
				editor.addEventListener("click", (e) => e.stopPropagation());

				const textarea = document.createElement("textarea");
				textarea.rows = 1;
				textarea.className = "utolpp-memo-textarea";
				textarea.placeholder = "メモ・TODO を入力... (Ctrl+Enter で保存)";
				textarea.value = currentText;

				const actions = document.createElement("div");
				actions.className = "utolpp-memo-actions";

				const saveBtn = document.createElement("button");
				saveBtn.type = "button";
				saveBtn.className = "utolpp-memo-btn utolpp-memo-btn-save";
				saveBtn.textContent = "保存";

				const cancelBtn = document.createElement("button");
				cancelBtn.type = "button";
				cancelBtn.className = "utolpp-memo-btn";
				cancelBtn.textContent = "キャンセル";

				const errorEl = document.createElement("div");
				errorEl.className = "utolpp-memo-error";
				errorEl.setAttribute("role", "alert");

				const commit = async () => {
					const nextText = textarea.value;
					const normalized = nextText.trim() === "" ? "" : nextText;
					if (normalized === currentText) {
						renderView(currentText);
						return;
					}
					try {
						await saveMemo(courseId, normalized);
						renderView(normalized);
					} catch (err) {
						errorEl.textContent = err.message || "保存に失敗しました";
					}
				};

				saveBtn.addEventListener("click", commit);
				cancelBtn.addEventListener("click", () => renderView(currentText));

				actions.append(saveBtn, cancelBtn);

				if (currentText.trim() !== "") {
					const deleteBtn = document.createElement("button");
					deleteBtn.type = "button";
					deleteBtn.className = "utolpp-memo-btn utolpp-memo-btn-delete";
					deleteBtn.textContent = "削除";
					deleteBtn.addEventListener("click", async () => {
						try {
							await saveMemo(courseId, "");
							renderView("");
						} catch (err) {
							errorEl.textContent = err.message || "削除に失敗しました";
						}
					});
					actions.appendChild(deleteBtn);
				}

				textarea.addEventListener("input", () => {
					errorEl.textContent = "";
					autoResize(textarea);
				});

				textarea.addEventListener("keydown", (e) => {
					if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
						e.preventDefault();
						commit();
					} else if (e.key === "Escape") {
						e.preventDefault();
						renderView(currentText);
					}
				});

				editor.append(textarea, actions, errorEl);
				slot.appendChild(editor);

				autoResize(textarea);
				textarea.focus();
				textarea.setSelectionRange(textarea.value.length, textarea.value.length);
			}

			// Prevent UTOL's course-link click handler on .timetable-course-top-btn
			trigger.addEventListener("mousedown", (e) => e.stopPropagation());
			trigger.addEventListener("click", (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (editing) {
					renderView(currentText);
				} else {
					openEditor();
				}
			});

			header.appendChild(trigger);
			renderView(currentText);

			const list = widgetsByCourse.get(courseId) ?? [];
			list.push({
				render: (nextText) => renderView(nextText),
				isEditing: () => editing,
			});
			widgetsByCourse.set(courseId, list);
		}

		// Sync live when memos change in another tab (e.g., course page) or another cell
		chrome.storage.onChanged.addListener((changes, areaName) => {
			if (areaName !== STORAGE_AREA) return;
			for (const [key, change] of Object.entries(changes)) {
				if (!key.startsWith(KEY_PREFIX)) continue;
				const courseId = key.slice(KEY_PREFIX.length);
				const widgets = widgetsByCourse.get(courseId);
				if (!widgets) continue;
				const nextText = typeof change.newValue === "string" ? change.newValue : "";
				for (const w of widgets) {
					if (!w.isEditing()) w.render(nextText);
				}
			}
		});
	}

	// =========================================================
	// Individual course page (/lms/course?idnumber=...)
	// =========================================================
	async function initCoursePage() {
		if (location.pathname !== "/lms/course") return;
		const courseId = new URLSearchParams(location.search).get("idnumber");
		if (!courseId) return;

		const titleHeader = document.querySelector(".course-title-header");
		if (!titleHeader) return;
		if (document.querySelector(".utolpp-course-memo-inline")) return;

		titleHeader.classList.add("utolpp-course-title-header");

		await migrateLocalMemos();
		const memos = await getMemos([courseId]);
		let savedText = memos[courseId] ?? "";

		const inlineWrap = document.createElement("div");
		inlineWrap.className = "utolpp-course-memo-inline";

		const box = document.createElement("div");
		box.className = "utolpp-course-memo-box";

		const headerRow = document.createElement("div");
		headerRow.className = "utolpp-course-memo-header";

		const title = document.createElement("div");
		title.className = "utolpp-course-memo-title";
		title.innerHTML = `${EDIT_ICON}<span>メモ</span>`;

		const meta = document.createElement("div");
		meta.className = "utolpp-course-memo-meta";

		const status = document.createElement("span");
		status.className = "utolpp-course-memo-status";
		status.textContent = savedText ? "保存済み" : "";

		const clearBtn = document.createElement("button");
		clearBtn.type = "button";
		clearBtn.className = "utolpp-course-memo-clear";
		clearBtn.title = "メモをクリア";
		clearBtn.textContent = "クリア";
		clearBtn.style.display = savedText ? "" : "none";

		meta.append(status, clearBtn);
		headerRow.append(title, meta);

		const textarea = document.createElement("textarea");
		textarea.rows = 1;
		textarea.className = "utolpp-memo-textarea utolpp-course-memo-textarea";
		textarea.placeholder = "時間割に表示するメモ・TODO...";
		textarea.value = savedText;

		let debounceTimer = null;

		async function persist(text) {
			if (debounceTimer) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}
			const normalized = text.trim() === "" ? "" : text;
			if (normalized === savedText) {
				status.classList.remove("is-error");
				status.textContent = savedText ? "保存済み" : "";
				return;
			}
			status.classList.remove("is-error");
			status.textContent = "保存中...";
			try {
				await saveMemo(courseId, normalized);
				savedText = normalized;
				status.textContent = normalized ? "保存済み" : "";
				clearBtn.style.display = normalized ? "" : "none";
			} catch (err) {
				status.classList.add("is-error");
				status.textContent = err.message || "保存に失敗しました";
			}
		}

		textarea.addEventListener("input", () => {
			status.classList.remove("is-error");
			status.textContent = "未保存...";
			clearBtn.style.display = textarea.value.trim() ? "" : "none";
			autoResize(textarea);
			if (debounceTimer) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				persist(textarea.value);
			}, 1000);
		});

		textarea.addEventListener("blur", () => {
			if (textarea.value !== savedText) {
				persist(textarea.value);
			}
		});

		textarea.addEventListener("keydown", (e) => {
			if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
				e.preventDefault();
				persist(textarea.value);
			}
		});

		clearBtn.addEventListener("click", () => {
			textarea.value = "";
			autoResize(textarea);
			persist("");
		});

		box.append(headerRow, textarea);
		inlineWrap.appendChild(box);

		const titleArea = titleHeader.querySelector(".course-view-header-title-area");
		if (titleArea) {
			titleArea.after(inlineWrap);
		} else {
			titleHeader.appendChild(inlineWrap);
		}
		autoResize(textarea);

		// Sync live if edited from the timetable tab
		chrome.storage.onChanged.addListener((changes, areaName) => {
			if (areaName !== STORAGE_AREA) return;
			const change = changes[storageKey(courseId)];
			if (!change) return;
			const nextText = typeof change.newValue === "string" ? change.newValue : "";
			savedText = nextText;
			if (document.activeElement !== textarea) {
				textarea.value = nextText;
				autoResize(textarea);
				status.classList.remove("is-error");
				status.textContent = nextText ? "保存済み" : "";
				clearBtn.style.display = nextText ? "" : "none";
			}
		});
	}

	if (location.pathname.startsWith("/lms/timetable")) {
		initTimetablePage();
	} else if (location.pathname === "/lms/course") {
		initCoursePage();
	}
})();
