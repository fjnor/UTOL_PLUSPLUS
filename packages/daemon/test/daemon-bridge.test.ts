import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
	acquireDaemonLock,
	computeExtensionIdFromPublicKey,
	DaemonRpcClient,
	DEFAULT_EXTENSION_ID,
	hmacSha256Hex,
	startDaemonServer,
	type RunningDaemon,
} from "../src/index.js";

const COURSE_ID = "2026_0340_FEN-EE2c08L1_01";
const MAT_UUID = "12345678-1234-4234-8234-1234567890ab";

async function connectFakeExtension(options: {
	port: number;
	secret: string;
	origin?: string;
	onExec?: (ws: WebSocket, reqId: string, op: { op: string; params: Record<string, unknown> }) => void;
}) {
	const extensionId = DEFAULT_EXTENSION_ID;
	const ws = new WebSocket(`ws://127.0.0.1:${options.port}/bridge`, {
		headers: {
			Origin: options.origin ?? `chrome-extension://${extensionId}`,
		},
	});
	const clientNonce = crypto.randomBytes(32).toString("hex");
	let phase: "challenge" | "ok" | "done" = "challenge";

	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => {
			ws.send(JSON.stringify({ type: "auth_hello", clientNonce, extensionVersion: "0.1.0" }));
		});
		ws.on("message", (raw) => {
			const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
			if (phase === "challenge" && msg.type === "auth_challenge") {
				const serverNonce = String(msg.serverNonce);
				const expectedServerProof = hmacSha256Hex(
					options.secret,
					`server:${extensionId}:${options.port}:${clientNonce}:${serverNonce}`,
				);
				if (msg.serverProof !== expectedServerProof) {
					ws.close(4003);
					reject(new Error("Fake extension rejected server proof"));
					return;
				}
				const clientProof = hmacSha256Hex(
					options.secret,
					`client:${extensionId}:${options.port}:${serverNonce}:${clientNonce}`,
				);
				phase = "ok";
				ws.send(JSON.stringify({ type: "auth_verify", clientProof }));
				return;
			}
			if (phase === "ok" && msg.type === "auth_ok") {
				phase = "done";
				resolve();
				return;
			}
			if (phase === "done" && msg.type === "exec_op") {
				options.onExec?.(
					ws,
					String(msg.reqId),
					msg.operation as { op: string; params: Record<string, unknown> },
				);
			}
		});
		ws.once("error", reject);
		ws.once("close", (code, reason) => {
			if (phase !== "done") {
				reject(new Error(`Closed before auth_ok: ${code} ${reason.toString()}`));
			}
		});
	});

	return ws;
}

describe("Daemon server, mutual HMAC WS bridge, DNS rebinding, dual validation, and streaming limits", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			if (fn) await fn();
		}
	});

	it("verifies extension/manifest.json key matches DEFAULT_EXTENSION_ID", async () => {
		const manifest = JSON.parse(
			await fs.readFile(path.resolve("extension/manifest.json"), "utf8"),
		) as { key: string };
		expect(computeExtensionIdFromPublicKey(manifest.key)).toBe(DEFAULT_EXTENSION_ID);
	});

	it("enforces Origin, Host DNS-rebinding defense, Bearer auth, RPC schema validation, and mutual HMAC handshake", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "utol-daemon-sec-"));
		cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

		const daemon = await startDaemonServer({
			port: 0,
			configDir: tmpDir,
			writeStateFiles: true,
			minRequestIntervalMs: 0,
		});
		cleanups.push(() => daemon.close());

		// 1. Bad WS Origin rejected
		await expect(
			connectFakeExtension({
				port: daemon.port,
				secret: daemon.pairingSecret,
				origin: "https://evil.example",
			}),
		).rejects.toThrow();

		// 2. Bad pairing secret rejected before sending client proof
		await expect(
			connectFakeExtension({
				port: daemon.port,
				secret: "0".repeat(64),
			}),
		).rejects.toThrow();

		// 3. DNS rebinding Host check via raw TCP socket, Origin check, and Bearer token check on HTTP /rpc
		const rawHostStatusLine = await new Promise<string>((resolve, reject) => {
			const sock = net.connect(daemon.port, "127.0.0.1", () => {
				sock.write(
					`POST /rpc HTTP/1.1\r\nHost: evil.rebind:${daemon.port}\r\nAuthorization: Bearer ${daemon.localApiToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
				);
			});
			let resp = "";
			sock.on("data", (chunk) => {
				resp += chunk.toString("utf8");
			});
			sock.on("end", () => resolve(resp.split("\r\n")[0] ?? ""));
			sock.on("error", reject);
		});
		expect(rawHostStatusLine).toContain("403");

		const withOrigin = await fetch(`http://127.0.0.1:${daemon.port}/rpc`, {
			method: "POST",
			headers: {
				Origin: "https://evil.example",
				Authorization: `Bearer ${daemon.localApiToken}`,
			},
			body: JSON.stringify({ method: "status" }),
		});
		expect(withOrigin.status).toBe(403);

		const noToken = await fetch(`http://127.0.0.1:${daemon.port}/rpc`, {
			method: "POST",
			headers: { Authorization: "Bearer wrong" },
			body: JSON.stringify({ method: "status" }),
		});
		expect(noToken.status).toBe(401);

		// 4. Daemon-side Stage 1 + Stage 2 allowlist blocks invalid parameters even before extension WS
		const client = new DaemonRpcClient(`http://${daemon.host}:${daemon.port}`, daemon.localApiToken);
		await expect(
			client.call("getCourse", { courseId: "bad&inject=1" }),
		).rejects.toMatchObject({ code: "FORBIDDEN_ACTION" });

		await expect(
			daemon.bridgeServer.fetchText({
				op: "getCourse",
				params: { idnumber: "bad&inject=1" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN_ACTION" });
	});

	it("reclaims stale lock when PID is reused by a non-utol process", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "utol-daemon-lock-"));
		cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

		// Simulate PID reuse: daemon.lock holds alive PID (our process) + dead port + old timestamp
		await fs.writeFile(
			path.join(tmpDir, "daemon.lock"),
			JSON.stringify({
				pid: process.pid,
				port: 1,
				instanceId: "dead-instance",
				startedAt: new Date(Date.now() - 60_000).toISOString(),
			}),
			{ mode: 0o600 },
		);

		const release = await acquireDaemonLock(tmpDir, "new-instance");
		await release();

		// Also verify missing or mismatched instanceId on /health does NOT prevent reclaiming an expired lock
		const fakeServer = http.createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true, service: "utol-daemon" })); // deliberately omits instanceId
		});
		await new Promise<void>((resolve) => fakeServer.listen(0, "127.0.0.1", () => resolve()));
		const fakePort = (fakeServer.address() as net.AddressInfo).port;
		cleanups.push(
			() => new Promise<void>((resolve) => fakeServer.close(() => resolve())),
		);

		await fs.writeFile(
			path.join(tmpDir, "daemon.lock"),
			JSON.stringify({
				pid: process.pid,
				port: fakePort,
				instanceId: "expected-id-123",
				startedAt: new Date(Date.now() - 60_000).toISOString(),
			}),
			{ mode: 0o600 },
		);

		const release2 = await acquireDaemonLock(tmpDir, "brand-new-id");
		await release2();
	});

	it("handles full RPC flow, 2-stage opaqueredirect AUTH_REQUIRED vs non-login UPSTREAM_ERROR, and streaming cumulative byte limit", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "utol-daemon-e2e-"));
		cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

		const daemon: RunningDaemon = await startDaemonServer({
			port: 0,
			configDir: tmpDir,
			writeStateFiles: true,
			minRequestIntervalMs: 0,
			maxAttachmentBytes: 1024, // 1KB cap for cumulative stream abort test
		});
		cleanups.push(() => daemon.close());

		let redirectMode: "none" | "login" | "other" = "none";
		let sendOversizedStream = false;
		let cancelledReqId = "";

		const ws = await connectFakeExtension({
			port: daemon.port,
			secret: daemon.pairingSecret,
			onExec: (sock, reqId, op) => {
				if (op.op === "getTimetable") {
					if (redirectMode !== "none") {
						sock.send(
							JSON.stringify({
								type: "op_result",
								reqId,
								ok: true,
								result: {
									status: 0,
									url: "https://utol.ecc.u-tokyo.ac.jp/lms/timetable",
									redirected: false,
									contentType: "",
									bodyText: "",
								},
							}),
						);
						return;
					}
					sock.send(
						JSON.stringify({
							type: "op_result",
							reqId,
							ok: true,
							result: {
								status: 200,
								url: "https://utol.ecc.u-tokyo.ac.jp/lms/timetable",
								redirected: false,
								contentType: "text/html",
								bodyText: `<html><head><title>時間割</title></head><body><form id="selectTimetable"><table class="div-table contents-detail"><tr class="div-table-data-row"><th class="div-table-colomn-period">１時限</th><td class="div-table-cell 1-yobicol"><div class="timetable-course-top-btn" id="${COURSE_ID}"><a class="bold-txt">計算機</a></div></td></tr></table></form></body></html>`,
							},
						}),
					);
					return;
				}
				if (op.op === "probeAuthTimetable") {
					sock.send(
						JSON.stringify({
							type: "op_result",
							reqId,
							ok: true,
							result: {
								status: 200,
								url:
									redirectMode === "login"
										? "https://utol.ecc.u-tokyo.ac.jp/login"
										: "https://utol.ecc.u-tokyo.ac.jp/lms/maintenance",
								redirected: true,
								contentType: "text/html",
								bodyText: redirectMode === "login" ? "<title>UTOL login</title>" : "<title>Maintenance</title>",
							},
						}),
					);
					return;
				}
				if (op.op === "getCourseMemos") {
					sock.send(
						JSON.stringify({
							type: "op_result",
							reqId,
							ok: true,
							result: { memos: { [COURSE_ID]: "持ち込み可" } },
						}),
					);
					return;
				}
				if (op.op === "getCourse") {
					sock.send(
						JSON.stringify({
							type: "op_result",
							reqId,
							ok: true,
							result: {
								status: 200,
								url: `https://utol.ecc.u-tokyo.ac.jp/lms/course?idnumber=${COURSE_ID}`,
								redirected: false,
								contentType: "text/html",
								bodyText: `<html><head><title>計算機 | コーストップ</title></head><body><h1 class="course-title-txt">計算機</h1><div id="courseContent"><div id="materialList"><div class="material" id="1001"><div id="direct_material_1001"><h3>資料</h3></div><div class="materialCss"><div class="course-view-material-file-name"><span class="fileName">handout.txt</span><span class="objectName">2026/12/01/10/${MAT_UUID}</span><span class="scanStatus">1</span><span class="resource_Id">2001</span><span class="openEndDate">2026/12/31</span><input id="dlMaterialId" value="1001" /></div></div></div></div></div></body></html>`,
							},
						}),
					);
					return;
				}
				if (op.op === "makeTempFile") {
					sock.send(
						JSON.stringify({
							type: "op_result",
							reqId,
							ok: true,
							result: {
								status: 200,
								url: "https://utol.ecc.u-tokyo.ac.jp/lms/course/make/tempfile",
								redirected: false,
								contentType: "text/plain",
								bodyText: "AbCdEfGhIj0123456789\n",
							},
						}),
					);
					return;
				}
				if (op.op === "downloadMaterialFile") {
					sock.send(
						JSON.stringify({
							type: "bin_start",
							reqId,
							status: 200,
							url: "https://utol.ecc.u-tokyo.ac.jp/lms/course/material/setfiledown/handout.txt",
							contentType: "application/octet-stream",
							contentDisposition: "attachment;filename*=utf-8'ja'handout.txt",
						}),
					);
					const payload = sendOversizedStream
						? Buffer.alloc(1500, 0x41)
						: Buffer.from("UTOL handout plain text content", "utf8");
					const frame = Buffer.alloc(40 + payload.length);
					frame.write(reqId, 0, 36, "ascii");
					frame.writeUInt32BE(0, 36);
					payload.copy(frame, 40);
					sock.send(frame);
					if (!sendOversizedStream) {
						sock.send(
							JSON.stringify({
								type: "bin_end",
								reqId,
								totalBytes: payload.length,
								totalChunks: 1,
							}),
						);
					}
				}
			},
		});
		ws.on("message", (raw) => {
			if (typeof raw !== "string" && !Buffer.isBuffer(raw)) return;
			try {
				const msg = JSON.parse(raw.toString()) as { type?: string; reqId?: string };
				if (msg.type === "cancel_op" && msg.reqId) cancelledReqId = msg.reqId;
			} catch {
				// ignore binary
			}
		});
		cleanups.push(async () => {
			ws.close();
		});

		const client = new DaemonRpcClient(`http://${daemon.host}:${daemon.port}`, daemon.localApiToken);

		const coursesRes = await client.call<{ courses: Array<{ memo?: string }> }>("listCourses");
		expect(coursesRes.courses[0]?.memo).toBe("持ち込み可");

		const ref = `mat:${COURSE_ID}:1001:2001:${MAT_UUID}`;
		const att1 = await client.call<{ textContent?: string; cached: boolean }>("getAttachment", {
			attachmentRef: ref,
		});
		expect(att1.cached).toBe(false);
		expect(att1.textContent).toBe("UTOL handout plain text content");

		const att2 = await client.call<{ cached: boolean }>("getAttachment", { attachmentRef: ref });
		expect(att2.cached).toBe(true);

		sendOversizedStream = true;
		await expect(
			client.call("getAttachment", { attachmentRef: ref, forceRefresh: true }),
		).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
		expect(cancelledReqId).not.toBe("");

		redirectMode = "login";
		await expect(client.call("listCourses", { forceRefresh: true })).rejects.toMatchObject({
			code: "AUTH_REQUIRED",
		});

		redirectMode = "other";
		await expect(client.call("listCourses", { forceRefresh: true })).rejects.toMatchObject({
			code: "UPSTREAM_ERROR",
		});
	});
});
