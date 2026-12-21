import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
	BridgeOperationSchema,
	buildAllowlistedOperationUrl,
	MAX_ATTACHMENT_BYTES,
	UtolError,
	type BridgeOperation,
	type FetchBinaryResult,
	type FetchTextResult,
	type FetcherStatus,
	type UtolFetcher,
	type UtolHttpOperation,
} from "@utol-pp/core";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { DEFAULT_DAEMON_PORT, hmacSha256Hex, timingSafeEqualHex } from "./config.js";

const NONCE_HEX_RE = /^[0-9a-f]{64}$/;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const OP_TIMEOUT_MS = 90_000;
export const WS_BRIDGE_MAX_PAYLOAD = 2 * 1024 * 1024;

type HandshakePhase = "await_hello" | "await_client_auth" | "authenticated";

interface ClientAuthState {
	phase: HandshakePhase;
	clientNonce?: string;
	serverNonce?: string;
	expiresAt: number;
	handshakeTimer?: NodeJS.Timeout;
	extensionVersion?: string;
}

interface PendingTextOp {
	kind: "text" | "memos";
	ws: WebSocket;
	resolve: (val: unknown) => void;
	reject: (err: unknown) => void;
	timer: NodeJS.Timeout;
}

interface PendingBinaryOp {
	kind: "binary";
	ws: WebSocket;
	started: boolean;
	status: number;
	url: string;
	contentType: string;
	contentDisposition: string;
	expectedContentLength?: number;
	expectedSeq: number;
	receivedBytes: number;
	chunks: Buffer[];
	resolve: (val: FetchBinaryResult) => void;
	reject: (err: unknown) => void;
	timer: NodeJS.Timeout;
}

type PendingOp = PendingTextOp | PendingBinaryOp;

export interface BridgeServerOptions {
	pairingSecret: string;
	expectedExtensionId: string;
	getBoundPort?: () => number;
	handshakeTimeoutMs?: number;
	opTimeoutMs?: number;
	maxAttachmentBytes?: number;
}

export class BridgeServer implements UtolFetcher {
	private readonly wss: WebSocketServer;
	private readonly states = new WeakMap<WebSocket, ClientAuthState>();
	private activeSocket: WebSocket | null = null;
	private readonly pending = new Map<string, PendingOp>();
	private readonly handshakeTimeoutMs: number;
	private readonly opTimeoutMs: number;
	private readonly maxAttachmentBytes: number;

	constructor(private readonly options: BridgeServerOptions) {
		this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
		this.opTimeoutMs = options.opTimeoutMs ?? OP_TIMEOUT_MS;
		this.maxAttachmentBytes = options.maxAttachmentBytes ?? MAX_ATTACHMENT_BYTES;
		this.wss = new WebSocketServer({
			noServer: true,
			maxPayload: WS_BRIDGE_MAX_PAYLOAD,
		});
		this.wss.on("connection", (ws) => this.handleConnection(ws));
	}

	handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
		const reqUrl = req.url ?? "";
		const origin = req.headers.origin;
		const expectedOrigin = `chrome-extension://${this.options.expectedExtensionId}`;

		if (reqUrl !== "/bridge" || origin !== expectedOrigin || this.wss.clients.size >= 16) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}

		this.wss.handleUpgrade(req, socket, head, (ws) => {
			this.wss.emit("connection", ws, req);
		});
	}

	isConnected(): boolean {
		return this.activeSocket !== null && this.activeSocket.readyState === 1;
	}

	async getStatus(): Promise<FetcherStatus> {
		if (!this.isConnected() || !this.activeSocket) {
			return { mode: "none", bridgeConnected: false };
		}
		const state = this.states.get(this.activeSocket);
		return {
			mode: "bridge",
			bridgeConnected: true,
			...(state?.extensionVersion ? { extensionVersion: state.extensionVersion } : {}),
		};
	}

	async fetchText(op: UtolHttpOperation): Promise<FetchTextResult> {
		const res = (await this.sendOperation(op, "text")) as FetchTextResult;
		if (
			op.op !== "probeAuthTimetable" &&
			(res.status === 0 || (res.redirected && isLoginUrl(res.url)))
		) {
			return this.confirmAuthRequiredAndThrow(res);
		}
		return res;
	}

	async fetchBinary(op: UtolHttpOperation): Promise<FetchBinaryResult> {
		const res = (await this.sendOperation(op, "binary")) as FetchBinaryResult;
		if (res.status === 0) {
			return this.confirmAuthRequiredAndThrow({
				status: res.status,
				url: res.url,
				redirected: false,
				contentType: res.contentType,
				bodyText: "",
			});
		}
		return res;
	}

	async getCourseMemos(courseIds: string[]): Promise<Record<string, string>> {
		if (!this.isConnected() || courseIds.length === 0) return {};
		const res = (await this.sendOperation(
			{ op: "getCourseMemos", params: { courseIds } },
			"memos",
		)) as { memos?: Record<string, string> };
		return res.memos ?? {};
	}

	async executeOperation(op: BridgeOperation): Promise<unknown> {
		if (op.op === "getCourseMemos") {
			return this.getCourseMemos(op.params.courseIds);
		}
		if (op.op === "downloadMaterialFile" || op.op === "downloadReportAttachment") {
			return this.fetchBinary(op);
		}
		return this.fetchText(op);
	}

	private async confirmAuthRequiredAndThrow(_initialRes: FetchTextResult): Promise<never> {
		// Stage 2 auth confirmation: bypass TTL cache via probeAuthTimetable (redirect: "follow")
		const probe = (await this.sendOperation(
			{ op: "probeAuthTimetable", params: {} },
			"text",
		)) as FetchTextResult;
		if (isLoginUrl(probe.url)) {
			throw new UtolError("AUTH_REQUIRED", "UTOL session expired or not logged in");
		}
		throw new UtolError(
			"UPSTREAM_ERROR",
			"UTOL request returned an unexpected non-login redirect",
			{ detail: "unexpected_redirect" },
		);
	}

	private sendOperation(
		op: BridgeOperation,
		kind: "text" | "binary" | "memos",
	): Promise<unknown> {
		const parsedOp = BridgeOperationSchema.safeParse(op);
		if (!parsedOp.success) {
			return Promise.reject(
				new UtolError("FORBIDDEN_ACTION", "Bridge operation failed schema validation"),
			);
		}
		if (parsedOp.data.op !== "getCourseMemos") {
			try {
				buildAllowlistedOperationUrl(parsedOp.data);
			} catch (err) {
				return Promise.reject(err);
			}
		}

		const ws = this.activeSocket;
		if (!ws || ws.readyState !== 1) {
			return Promise.reject(
				new UtolError("BRIDGE_OFFLINE", "Chrome extension WebSocket bridge is not connected"),
			);
		}
		const state = this.states.get(ws);
		if (!state || state.phase !== "authenticated") {
			return Promise.reject(
				new UtolError("BRIDGE_OFFLINE", "Chrome extension WebSocket bridge is not authenticated"),
			);
		}

		const reqId = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(reqId);
				if (ws.readyState === 1) {
					ws.send(JSON.stringify({ type: "cancel_op", reqId }));
				}
				reject(new UtolError("UPSTREAM_ERROR", `Bridge operation ${parsedOp.data.op} timed out`));
			}, this.opTimeoutMs);

			if (kind === "binary") {
				this.pending.set(reqId, {
					kind: "binary",
					ws,
					started: false,
					status: 0,
					url: "",
					contentType: "",
					contentDisposition: "",
					expectedSeq: 0,
					receivedBytes: 0,
					chunks: [],
					resolve: resolve as (val: FetchBinaryResult) => void,
					reject,
					timer,
				});
			} else {
				this.pending.set(reqId, {
					kind,
					ws,
					resolve,
					reject,
					timer,
				});
			}

			ws.send(
				JSON.stringify({
					type: "exec_op",
					reqId,
					operation: parsedOp.data,
				}),
				(err) => {
					if (err) {
						clearTimeout(timer);
						this.pending.delete(reqId);
						reject(new UtolError("BRIDGE_OFFLINE", "Failed to send operation to extension", { cause: err }));
					}
				},
			);
		});
	}

	private handleConnection(ws: WebSocket): void {
		const expiresAt = Date.now() + this.handshakeTimeoutMs;
		const handshakeTimer = setTimeout(() => {
			const current = this.states.get(ws);
			if (current && current.phase !== "authenticated") {
				current.clientNonce = undefined;
				current.serverNonce = undefined;
				ws.close(4001, "Handshake timeout");
			}
		}, this.handshakeTimeoutMs);

		this.states.set(ws, {
			phase: "await_hello",
			expiresAt,
			handshakeTimer,
		});

		ws.on("message", (raw, isBinary) => {
			if (isBinary) {
				this.handleBinaryFrame(ws, raw);
				return;
			}
			this.handleTextFrame(ws, raw);
		});

		ws.on("close", () => {
			const current = this.states.get(ws);
			if (current?.handshakeTimer) clearTimeout(current.handshakeTimer);
			if (current) {
				current.clientNonce = undefined;
				current.serverNonce = undefined;
			}
			if (this.activeSocket === ws) {
				this.activeSocket = null;
			}
			this.rejectPendingForSocket(ws, "Chrome extension disconnected during request");
		});

		ws.on("error", () => {
			ws.close();
		});
	}

	private handleTextFrame(ws: WebSocket, raw: RawData): void {
		const state = this.states.get(ws);
		if (!state) return;

		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(rawDataToBuffer(raw).toString("utf8")) as Record<string, unknown>;
		} catch {
			ws.close(1003, "Invalid JSON");
			return;
		}

		if (state.phase !== "authenticated") {
			this.handleHandshakeMessage(ws, state, msg);
			return;
		}

		if (msg.type === "ping") {
			ws.send(JSON.stringify({ type: "pong", ts: msg.ts ?? Date.now() }));
			return;
		}

		const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
		const pend = this.pending.get(reqId);
		if (!pend || pend.ws !== ws) return;

		if (msg.type === "op_result" && pend.kind !== "binary") {
			clearTimeout(pend.timer);
			this.pending.delete(reqId);
			pend.resolve(msg.result);
			return;
		}

		if (msg.type === "op_error") {
			clearTimeout(pend.timer);
			this.pending.delete(reqId);
			const errObj = (msg.error ?? {}) as { code?: string; message?: string; detail?: string };
			const code = isErrorCode(errObj.code) ? errObj.code : "UPSTREAM_ERROR";
			pend.reject(
				new UtolError(code, errObj.message ?? "Extension operation failed", {
					detail: errObj.detail,
				}),
			);
			return;
		}

		if (msg.type === "bin_start" && pend.kind === "binary") {
			const contentLength =
				typeof msg.contentLength === "number" && Number.isFinite(msg.contentLength)
					? msg.contentLength
					: undefined;
			if (contentLength !== undefined && contentLength > this.maxAttachmentBytes) {
				clearTimeout(pend.timer);
				this.pending.delete(reqId);
				pend.chunks = [];
				ws.send(JSON.stringify({ type: "cancel_op", reqId }));
				pend.reject(
					new UtolError(
						"FILE_TOO_LARGE",
						`Attachment Content-Length ${contentLength} exceeds limit`,
					),
				);
				return;
			}
			pend.started = true;
			pend.status = typeof msg.status === "number" ? msg.status : 0;
			pend.url = typeof msg.url === "string" ? msg.url : "";
			pend.contentType = typeof msg.contentType === "string" ? msg.contentType : "";
			pend.contentDisposition =
				typeof msg.contentDisposition === "string" ? msg.contentDisposition : "";
			pend.expectedContentLength = contentLength;
			return;
		}

		if (msg.type === "bin_end" && pend.kind === "binary") {
			clearTimeout(pend.timer);
			this.pending.delete(reqId);
			const totalBytes = typeof msg.totalBytes === "number" ? msg.totalBytes : -1;
			const totalChunks = typeof msg.totalChunks === "number" ? msg.totalChunks : -1;
			if (
				!pend.started ||
				pend.receivedBytes !== totalBytes ||
				pend.chunks.length !== totalChunks
			) {
				pend.chunks = [];
				pend.reject(new UtolError("UPSTREAM_ERROR", "Incomplete binary transfer from bridge"));
				return;
			}
			const full = Buffer.concat(pend.chunks);
			pend.chunks = [];
			pend.resolve({
				status: pend.status,
				url: pend.url,
				contentType: pend.contentType,
				contentDisposition: pend.contentDisposition,
				data: new Uint8Array(full.buffer, full.byteOffset, full.byteLength),
			});
			return;
		}

		if (msg.type === "bin_abort" && pend.kind === "binary") {
			clearTimeout(pend.timer);
			this.pending.delete(reqId);
			pend.chunks = [];
			const code = isErrorCode(msg.code) ? msg.code : "UPSTREAM_ERROR";
			const message =
				typeof msg.message === "string" ? msg.message : "Binary transfer aborted by extension";
			pend.reject(new UtolError(code, message));
		}
	}

	private handleBinaryFrame(ws: WebSocket, raw: RawData): void {
		const state = this.states.get(ws);
		if (!state || state.phase !== "authenticated") {
			ws.close(1008, "Binary frame before authentication");
			return;
		}

		const buf = rawDataToBuffer(raw);
		if (buf.length < 40) {
			return;
		}

		const reqId = buf.subarray(0, 36).toString("ascii");
		const seq = buf.readUInt32BE(36);
		const payload = buf.subarray(40);

		const pend = this.pending.get(reqId);
		if (!pend || pend.ws !== ws || pend.kind !== "binary" || !pend.started) {
			return;
		}

		if (seq !== pend.expectedSeq) {
			clearTimeout(pend.timer);
			this.pending.delete(reqId);
			pend.chunks = [];
			ws.send(JSON.stringify({ type: "cancel_op", reqId }));
			pend.reject(new UtolError("UPSTREAM_ERROR", "Out-of-order binary chunk from bridge"));
			return;
		}

		pend.expectedSeq += 1;
		pend.receivedBytes += payload.length;

		if (pend.receivedBytes > this.maxAttachmentBytes) {
			clearTimeout(pend.timer);
			this.pending.delete(reqId);
			pend.chunks = [];
			ws.send(JSON.stringify({ type: "cancel_op", reqId }));
			pend.reject(
				new UtolError(
					"FILE_TOO_LARGE",
					`Streamed attachment exceeded ${this.maxAttachmentBytes} byte limit`,
				),
			);
			return;
		}

		pend.chunks.push(Buffer.from(payload));
	}

	private rejectPendingForSocket(ws: WebSocket, message: string): void {
		for (const [reqId, pend] of this.pending.entries()) {
			if (pend.ws !== ws) continue;
			clearTimeout(pend.timer);
			if (pend.kind === "binary") pend.chunks = [];
			pend.reject(new UtolError("BRIDGE_OFFLINE", message));
			this.pending.delete(reqId);
		}
	}

	private getBoundPort(): number {
		return this.options.getBoundPort ? this.options.getBoundPort() : DEFAULT_DAEMON_PORT;
	}

	private handleHandshakeMessage(
		ws: WebSocket,
		state: ClientAuthState,
		msg: Record<string, unknown>,
	): void {
		if (Date.now() > state.expiresAt) {
			state.clientNonce = undefined;
			state.serverNonce = undefined;
			ws.close(4001, "Handshake expired");
			return;
		}

		const port = this.getBoundPort();
		const extensionId = this.options.expectedExtensionId;

		if (state.phase === "await_hello" && msg.type === "auth_hello") {
			const clientNonce = typeof msg.clientNonce === "string" ? msg.clientNonce : "";
			if (!NONCE_HEX_RE.test(clientNonce)) {
				ws.close(4002, "Invalid clientNonce");
				return;
			}
			const serverNonce = crypto.randomBytes(32).toString("hex");
			const serverProof = hmacSha256Hex(
				this.options.pairingSecret,
				`server:${extensionId}:${port}:${clientNonce}:${serverNonce}`,
			);
			state.phase = "await_client_auth";
			state.clientNonce = clientNonce;
			state.serverNonce = serverNonce;
			if (typeof msg.extensionVersion === "string") {
				state.extensionVersion = msg.extensionVersion.slice(0, 32);
			}
			ws.send(JSON.stringify({ type: "auth_challenge", serverNonce, serverProof }));
			return;
		}

		if (state.phase === "await_client_auth" && msg.type === "auth_verify") {
			const clientNonce = state.clientNonce;
			const serverNonce = state.serverNonce;
			// Single-use nonce consumption: clear immediately regardless of verification outcome
			state.clientNonce = undefined;
			state.serverNonce = undefined;

			const clientProof = typeof msg.clientProof === "string" ? msg.clientProof : "";
			if (!clientNonce || !serverNonce || !NONCE_HEX_RE.test(clientProof)) {
				ws.close(4003, "Invalid handshake state or proof format");
				return;
			}

			const expected = hmacSha256Hex(
				this.options.pairingSecret,
				`client:${extensionId}:${port}:${serverNonce}:${clientNonce}`,
			);
			if (!timingSafeEqualHex(clientProof, expected)) {
				ws.close(4003, "Invalid client proof");
				return;
			}

			state.phase = "authenticated";
			if (state.handshakeTimer) {
				clearTimeout(state.handshakeTimer);
				state.handshakeTimer = undefined;
			}

			if (this.activeSocket && this.activeSocket !== ws) {
				const previous = this.activeSocket;
				this.activeSocket = ws;
				this.rejectPendingForSocket(previous, "Replaced by new bridge connection");
				try {
					previous.close(1000, "Replaced by new bridge connection");
				} catch {
					// ignore
				}
			} else {
				this.activeSocket = ws;
			}
			ws.send(JSON.stringify({ type: "auth_ok" }));
			return;
		}

		state.clientNonce = undefined;
		state.serverNonce = undefined;
		ws.close(1008, "Unexpected handshake message");
	}

	async close(): Promise<void> {
		for (const client of this.wss.clients) {
			try {
				client.close(1001, "Daemon shutting down");
			} catch {
				// ignore
			}
		}
		await new Promise<void>((resolve) => {
			this.wss.close(() => resolve());
		});
	}
}

function rawDataToBuffer(raw: RawData): Buffer {
	if (Buffer.isBuffer(raw)) return raw;
	if (Array.isArray(raw)) return Buffer.concat(raw);
	return Buffer.from(raw);
}

function isLoginUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return parsed.pathname === "/login" || parsed.pathname.startsWith("/saml/");
	} catch {
		return false;
	}
}

function isErrorCode(val: unknown): val is UtolError["code"] {
	return (
		val === "AUTH_REQUIRED" ||
		val === "BRIDGE_OFFLINE" ||
		val === "FORBIDDEN_ACTION" ||
		val === "NOT_FOUND" ||
		val === "UPSTREAM_ERROR" ||
		val === "FILE_TOO_LARGE" ||
		val === "RATE_LIMITED" ||
		val === "PARSE_ERROR"
	);
}
