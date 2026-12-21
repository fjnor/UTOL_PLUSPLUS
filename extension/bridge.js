import {
	BridgeGuardError,
	COURSE_ID_RE,
	NONCE_HEX_RE,
	UUID_RE,
	buildOperationRequest,
} from "./allowlist-guard.js";

const DEFAULT_PORT = 19283;
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_TEXT_BYTES = 1_500_000;
const STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_WS_BUFFERED_AMOUNT = 2 * 1024 * 1024;
const WS_BACKPRESSURE_TIMEOUT_MS = 30_000;
const HEARTBEAT_MS = 20_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const KEEPALIVE_ALARM = "utol-bridge-keepalive";

const STORAGE_KEYS = {
	enabled: "utolBridgeEnabled",
	port: "utolBridgePort",
	token: "utolPairingToken",
};

function bytesToHex(bytes) {
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

async function importHmacKey(secret) {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

async function signHmacHex(key, message) {
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
	return bytesToHex(new Uint8Array(sig));
}

async function verifyHmacHex(key, message, hexSig) {
	if (!NONCE_HEX_RE.test(hexSig)) return false;
	return crypto.subtle.verify("HMAC", key, hexToBytes(hexSig), new TextEncoder().encode(message));
}

let socket = null;
let socketAuthenticated = false;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let handshakePhase = "idle";
let handshakeClientNonce = null;
let handshakeTimer = null;
let lastStatus = {
	state: "disconnected",
	lastError: "",
	port: DEFAULT_PORT,
	enabled: true,
	hasToken: false,
	lastConnectedAt: null,
};
const activeControllers = new Map();

async function getConfig() {
	const raw = await chrome.storage.local.get([
		STORAGE_KEYS.enabled,
		STORAGE_KEYS.port,
		STORAGE_KEYS.token,
	]);
	const enabled = raw[STORAGE_KEYS.enabled] !== false;
	const portNum = Number(raw[STORAGE_KEYS.port]);
	const port = Number.isInteger(portNum) && portNum > 0 && portNum < 65536 ? portNum : DEFAULT_PORT;
	const rawToken = typeof raw[STORAGE_KEYS.token] === "string" ? raw[STORAGE_KEYS.token].trim() : "";
	const token = rawToken.toLowerCase();
	const tokenValid = NONCE_HEX_RE.test(token);
	return { enabled, port, rawToken, token: tokenValid ? token : "", tokenValid };
}

function clearTimers() {
	if (heartbeatTimer) {
		clearInterval(heartbeatTimer);
		heartbeatTimer = null;
	}
	if (handshakeTimer) {
		clearTimeout(handshakeTimer);
		handshakeTimer = null;
	}
}

function disconnectSocket(reason = "Disconnected") {
	clearTimers();
	socketAuthenticated = false;
	handshakePhase = "idle";
	handshakeClientNonce = null;
	for (const controller of activeControllers.values()) {
		controller.abort();
	}
	activeControllers.clear();

	if (socket) {
		try {
			socket.close(1000, reason);
		} catch {
			// ignore
		}
		socket = null;
	}
}

function scheduleReconnect() {
	if (reconnectTimer) return;
	const delay = Math.min(30_000, 1000 * 2 ** reconnectAttempts);
	reconnectAttempts = Math.min(reconnectAttempts + 1, 5);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		void ensureConnected();
	}, delay);
}

async function waitForWsBuffer(ws, signal, timeoutMs = WS_BACKPRESSURE_TIMEOUT_MS) {
	const start = Date.now();
	while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > MAX_WS_BUFFERED_AMOUNT) {
		if (signal.aborted) {
			throw new DOMException("Operation aborted while waiting on WS buffer", "AbortError");
		}
		if (Date.now() - start > timeoutMs) {
			throw new BridgeGuardError("UPSTREAM_ERROR", "WebSocket backpressure timeout");
		}
		await new Promise((resolve) => {
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			}, 25);
			const onAbort = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				resolve();
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}
	if (signal.aborted) {
		throw new DOMException("Operation aborted", "AbortError");
	}
	if (ws.readyState !== WebSocket.OPEN) {
		throw new BridgeGuardError("BRIDGE_OFFLINE", "WebSocket closed during transfer");
	}
}

async function readBoundedText(res, controller, maxBytes) {
	if (!res.body) {
		return await res.text();
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: false });
	let totalBytes = 0;
	let out = "";
	let completed = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				controller.abort();
				throw new BridgeGuardError(
					"UPSTREAM_ERROR",
					`Text response exceeded ${maxBytes} byte WS bridge limit`,
				);
			}
			out += decoder.decode(value, { stream: true });
		}
		out += decoder.decode();
		completed = true;
		return out;
	} finally {
		if (!completed) {
			controller.abort();
			try {
				await reader.cancel();
			} catch {
				// ignore
			}
		}
	}
}

async function handleGetCourseMemos(courseIds) {
	if (!Array.isArray(courseIds)) return {};
	const validIds = courseIds.filter((id) => typeof id === "string" && COURSE_ID_RE.test(id));
	if (validIds.length === 0) return {};
	const keys = [...new Set(validIds)].map((id) => `memo:${id}`);
	const raw = await chrome.storage.sync.get(keys);
	const memos = {};
	for (const id of validIds) {
		const val = raw[`memo:${id}`];
		if (typeof val === "string" && val.trim()) {
			memos[id] = val;
		}
	}
	return memos;
}

async function handleExecOperation(ws, msg) {
	const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
	const operation = msg.operation;
	if (!UUID_RE.test(reqId) || !operation) return;

	const controller = new AbortController();
	activeControllers.set(reqId, controller);

	try {
		if (operation.op === "getCourseMemos") {
			const memos = await handleGetCourseMemos(operation.params?.courseIds);
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ type: "op_result", reqId, ok: true, result: { memos } }));
			}
			return;
		}

		const built = buildOperationRequest(operation);
		const res = await fetch(built.url, {
			method: "GET",
			credentials: "include",
			redirect: built.redirect,
			signal: controller.signal,
		});

		if (!built.binary) {
			const isOpaque = res.type === "opaqueredirect" || res.status === 0;
			const bodyText = isOpaque ? "" : await readBoundedText(res, controller, MAX_TEXT_BYTES);
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(
					JSON.stringify({
						type: "op_result",
						reqId,
						ok: true,
						result: {
							status: res.status,
							url: res.url || built.url,
							redirected: res.redirected,
							contentType: res.headers.get("content-type") ?? "",
							bodyText,
						},
					}),
				);
			}
			return;
		}

		const isOpaque = res.type === "opaqueredirect" || res.status === 0;
		const contentType = res.headers.get("content-type") ?? "";
		const contentDisposition = res.headers.get("content-disposition") ?? "";
		const clHeader = res.headers.get("content-length");
		const parsedCl = clHeader !== null ? Number(clHeader) : undefined;

		if (parsedCl !== undefined && Number.isFinite(parsedCl) && parsedCl > MAX_ATTACHMENT_BYTES) {
			controller.abort();
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(
					JSON.stringify({
						type: "bin_abort",
						reqId,
						code: "FILE_TOO_LARGE",
						message: `Attachment Content-Length ${parsedCl} exceeds 100MB limit`,
					}),
				);
			}
			return;
		}

		if (ws.readyState === WebSocket.OPEN) {
			ws.send(
				JSON.stringify({
					type: "bin_start",
					reqId,
					status: res.status,
					url: res.url || built.url,
					contentType,
					contentDisposition,
					...(parsedCl !== undefined && Number.isFinite(parsedCl) ? { contentLength: parsedCl } : {}),
				}),
			);
		}

		if (isOpaque || !res.body) {
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ type: "bin_end", reqId, totalBytes: 0, totalChunks: 0 }));
			}
			return;
		}

		const reader = res.body.getReader();
		const reqIdBytes = new TextEncoder().encode(reqId);
		let seq = 0;
		let totalBytes = 0;
		let streamCompleted = false;

		try {
			while (true) {
				if (controller.signal.aborted) {
					return;
				}
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;

				totalBytes += value.byteLength;
				if (totalBytes > MAX_ATTACHMENT_BYTES) {
					controller.abort();
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(
							JSON.stringify({
								type: "bin_abort",
								reqId,
								code: "FILE_TOO_LARGE",
								message: "Streamed attachment exceeded 100MB limit",
							}),
						);
					}
					return;
				}

				for (let offset = 0; offset < value.byteLength; offset += STREAM_CHUNK_BYTES) {
					await waitForWsBuffer(ws, controller.signal);
					const slice = value.subarray(
						offset,
						Math.min(offset + STREAM_CHUNK_BYTES, value.byteLength),
					);
					const frame = new Uint8Array(40 + slice.byteLength);
					frame.set(reqIdBytes.subarray(0, 36), 0);
					new DataView(frame.buffer).setUint32(36, seq, false);
					frame.set(slice, 40);
					ws.send(frame.buffer);
					seq += 1;
				}
			}

			streamCompleted = true;
			if (ws.readyState === WebSocket.OPEN && !controller.signal.aborted) {
				ws.send(JSON.stringify({ type: "bin_end", reqId, totalBytes, totalChunks: seq }));
			}
		} finally {
			if (!streamCompleted) {
				controller.abort();
				try {
					await reader.cancel();
				} catch {
					// ignore
				}
			}
		}
	} catch (err) {
		controller.abort();
		if (err instanceof DOMException && err.name === "AbortError") {
			return;
		}
		const code = err instanceof BridgeGuardError ? err.code : "UPSTREAM_ERROR";
		const message = err instanceof Error ? err.message : String(err);
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify({ type: "op_error", reqId, error: { code, message } }));
		}
	} finally {
		activeControllers.delete(reqId);
	}
}

async function ensureConnected(forceReconnect = false) {
	const cfg = await getConfig();
	lastStatus.port = cfg.port;
	lastStatus.enabled = cfg.enabled;
	lastStatus.hasToken = cfg.rawToken.length > 0;

	if (!cfg.enabled) {
		disconnectSocket("Bridge disabled");
		lastStatus.state = "disabled";
		lastStatus.lastError = "";
		return;
	}

	if (!cfg.rawToken) {
		disconnectSocket("Missing pairing token");
		lastStatus.state = "unconfigured";
		lastStatus.lastError = "ペアリングトークンが未設定です";
		return;
	}

	if (!cfg.tokenValid) {
		disconnectSocket("Invalid pairing token format");
		lastStatus.state = "error";
		lastStatus.lastError = "ペアリングトークンは 64 桁の 16 進文字列を指定してください";
		return;
	}

	// Import the key before touching the socket so that everything from the
	// "already connected?" check to `socket = ws` runs without an await.
	// Otherwise concurrent calls (e.g. storage.onChanged + popup "reconnect")
	// can both pass the check and open two sockets.
	let hmacKey;
	try {
		hmacKey = await importHmacKey(cfg.token);
	} catch (err) {
		lastStatus.state = "error";
		lastStatus.lastError = err instanceof Error ? err.message : String(err);
		return;
	}

	if (forceReconnect) {
		disconnectSocket("Reconnect requested");
	}

	if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
		return;
	}

	lastStatus.state = "connecting";
	lastStatus.lastError = "";

	const extensionId = chrome.runtime.id;
	const port = cfg.port;
	const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
	ws.binaryType = "arraybuffer";
	socket = ws;
	socketAuthenticated = false;
	handshakePhase = "await_challenge";
	const nonceBytes = new Uint8Array(32);
	crypto.getRandomValues(nonceBytes);
	handshakeClientNonce = bytesToHex(nonceBytes);

	handshakeTimer = setTimeout(() => {
		if (!socketAuthenticated && socket === ws) {
			lastStatus.state = "error";
			lastStatus.lastError = "認証タイムアウト";
			ws.close(4001, "Handshake timeout");
		}
	}, HANDSHAKE_TIMEOUT_MS);

	ws.addEventListener("open", () => {
		if (socket !== ws || !handshakeClientNonce) return;
		ws.send(
			JSON.stringify({
				type: "auth_hello",
				clientNonce: handshakeClientNonce,
				extensionVersion: chrome.runtime.getManifest().version,
			}),
		);
	});

	ws.addEventListener("message", async (ev) => {
		if (socket !== ws || typeof ev.data !== "string") return;
		let msg;
		try {
			msg = JSON.parse(ev.data);
		} catch {
			return;
		}

		if (!socketAuthenticated) {
			if (handshakePhase === "await_challenge" && msg.type === "auth_challenge") {
				const clientNonce = handshakeClientNonce;
				handshakeClientNonce = null;
				const serverNonce = typeof msg.serverNonce === "string" ? msg.serverNonce : "";
				const serverProof = typeof msg.serverProof === "string" ? msg.serverProof : "";

				if (!clientNonce || !NONCE_HEX_RE.test(serverNonce)) {
					lastStatus.state = "error";
					lastStatus.lastError = "不正なサーバーチャレンジ";
					ws.close(4002, "Invalid serverNonce");
					return;
				}

				const validServer = await verifyHmacHex(
					hmacKey,
					`server:${extensionId}:${port}:${clientNonce}:${serverNonce}`,
					serverProof,
				);
				if (!validServer) {
					lastStatus.state = "error";
					lastStatus.lastError = "サーバー認証に失敗しました（トークン不一致）";
					ws.close(4003, "Server authentication failed");
					return;
				}

				const clientProof = await signHmacHex(
					hmacKey,
					`client:${extensionId}:${port}:${serverNonce}:${clientNonce}`,
				);
				handshakePhase = "await_ok";
				ws.send(JSON.stringify({ type: "auth_verify", clientProof }));
				return;
			}

			if (handshakePhase === "await_ok" && msg.type === "auth_ok") {
				if (handshakeTimer) {
					clearTimeout(handshakeTimer);
					handshakeTimer = null;
				}
				socketAuthenticated = true;
				handshakePhase = "authenticated";
				reconnectAttempts = 0;
				lastStatus.state = "connected";
				lastStatus.lastError = "";
				lastStatus.lastConnectedAt = new Date().toISOString();

				heartbeatTimer = setInterval(() => {
					if (ws.readyState === WebSocket.OPEN && socketAuthenticated) {
						ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
					}
				}, HEARTBEAT_MS);
				return;
			}
			return;
		}

		if (msg.type === "pong") return;
		if (msg.type === "cancel_op" && typeof msg.reqId === "string") {
			activeControllers.get(msg.reqId)?.abort();
			return;
		}
		if (msg.type === "exec_op") {
			void handleExecOperation(ws, msg);
		}
	});

	ws.addEventListener("close", (ev) => {
		if (socket === ws) {
			disconnectSocket("Socket closed");
			void getConfig().then((latest) => {
				if (!latest.enabled) {
					lastStatus.state = "disabled";
				} else {
					lastStatus.state = "disconnected";
					if (ev.reason && !lastStatus.lastError) {
						lastStatus.lastError = ev.reason;
					}
					scheduleReconnect();
				}
			});
		}
	});

	ws.addEventListener("error", () => {
		if (socket === ws && !lastStatus.lastError) {
			lastStatus.lastError = "ローカルデーモンに接続できません";
		}
	});
}

function registerKeepaliveAlarm() {
	chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
}

chrome.runtime.onInstalled.addListener(() => {
	registerKeepaliveAlarm();
	void ensureConnected();
});

chrome.runtime.onStartup.addListener(() => {
	registerKeepaliveAlarm();
	void ensureConnected();
});

chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name === KEEPALIVE_ALARM) {
		void ensureConnected();
	}
});

chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== "local") return;
	if (
		STORAGE_KEYS.enabled in changes ||
		STORAGE_KEYS.port in changes ||
		STORAGE_KEYS.token in changes
	) {
		void ensureConnected(true);
	}
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	if (!msg || typeof msg !== "object") return false;
	if (msg.type === "get_status") {
		void getConfig().then((cfg) => {
			sendResponse({
				...lastStatus,
				port: cfg.port,
				enabled: cfg.enabled,
				hasToken: cfg.rawToken.length > 0,
				extensionId: chrome.runtime.id,
			});
		});
		return true;
	}
	if (msg.type === "reconnect") {
		reconnectAttempts = 0;
		void ensureConnected(true).then(() => sendResponse({ ok: true }));
		return true;
	}
	return false;
});

registerKeepaliveAlarm();
void ensureConnected();
