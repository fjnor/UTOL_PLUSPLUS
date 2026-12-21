const STORAGE_KEYS = {
	enabled: "utolBridgeEnabled",
	port: "utolBridgePort",
	token: "utolPairingToken",
};

const statusBadge = document.getElementById("statusBadge");
const errorText = document.getElementById("errorText");
const enabledToggle = document.getElementById("enabledToggle");
const portInput = document.getElementById("portInput");
const tokenInput = document.getElementById("tokenInput");
const saveBtn = document.getElementById("saveBtn");
const reconnectBtn = document.getElementById("reconnectBtn");
const metaNote = document.getElementById("metaNote");

const STATE_LABELS = {
	connected: "接続済み",
	connecting: "接続中...",
	disconnected: "未接続",
	disabled: "停止中 (OFF)",
	unconfigured: "未設定",
	error: "エラー",
};

async function refreshStatus() {
	const status = await chrome.runtime.sendMessage({ type: "get_status" });
	if (!status) return;
	statusBadge.textContent = STATE_LABELS[status.state] ?? status.state;
	statusBadge.className = `status-badge status-${status.state}`;
	errorText.textContent = status.lastError || "";
	metaNote.textContent = `Extension ID: ${status.extensionId}`;
}

async function init() {
	const cfg = await chrome.storage.local.get([
		STORAGE_KEYS.enabled,
		STORAGE_KEYS.port,
		STORAGE_KEYS.token,
	]);
	enabledToggle.checked = cfg[STORAGE_KEYS.enabled] !== false;
	portInput.value = String(cfg[STORAGE_KEYS.port] ?? 19283);
	tokenInput.value = typeof cfg[STORAGE_KEYS.token] === "string" ? cfg[STORAGE_KEYS.token] : "";
	await refreshStatus();
	setInterval(() => {
		void refreshStatus();
	}, 1500);
}

enabledToggle.addEventListener("change", async () => {
	await chrome.storage.local.set({ [STORAGE_KEYS.enabled]: enabledToggle.checked });
	setTimeout(() => void refreshStatus(), 200);
});

saveBtn.addEventListener("click", async () => {
	const port = Number(portInput.value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		errorText.textContent = "ポート番号は 1〜65535 で指定してください";
		return;
	}
	const rawToken = tokenInput.value.trim();
	if (rawToken && !/^[0-9a-f]{64}$/i.test(rawToken)) {
		errorText.textContent = "ペアリングトークンは 64 桁の 16 進文字列を指定してください";
		return;
	}
	const token = rawToken.toLowerCase();
	await chrome.storage.local.set({
		[STORAGE_KEYS.enabled]: enabledToggle.checked,
		[STORAGE_KEYS.port]: port,
		[STORAGE_KEYS.token]: token,
	});
	await chrome.runtime.sendMessage({ type: "reconnect" });
	setTimeout(() => void refreshStatus(), 300);
});

reconnectBtn.addEventListener("click", async () => {
	await chrome.runtime.sendMessage({ type: "reconnect" });
	setTimeout(() => void refreshStatus(), 300);
});

void init();
