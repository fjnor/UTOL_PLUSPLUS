import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
	COURSE_ID_RE,
	KIKAN_CD_RE,
	NUMERIC_ID_RE,
	toSafeErrorPayload,
	UtolError,
	UtolService,
	YEAR_RE,
} from "@utol-pp/core";
import { z } from "zod";
import { BridgeServer } from "./bridge-server.js";
import {
	acquireDaemonLock,
	DEFAULT_DAEMON_HOST,
	DEFAULT_DAEMON_PORT,
	DEFAULT_EXTENSION_ID,
	getConfigDir,
	hashPairingToken,
	loadOrCreatePairingSecret,
	timingSafeEqualStrings,
	updateDaemonLockMetadata,
	type DaemonRuntimeState,
} from "./config.js";

const EmptyParamsSchema = z.object({}).strict();
const ListCoursesParamsSchema = z
	.object({
		year: z.string().regex(YEAR_RE).optional(),
		term: z.string().regex(KIKAN_CD_RE).optional(),
		all: z.boolean().optional(),
		forceRefresh: z.boolean().optional(),
	})
	.strict();
const ListTasksParamsSchema = z
	.object({
		dueWithinDays: z.number().int().positive().max(365).optional(),
		type: z.enum(["report", "examination", "survey", "all"]).optional(),
		unsubmittedOnly: z.boolean().optional(),
		forceRefresh: z.boolean().optional(),
	})
	.strict();
const CourseParamsSchema = z
	.object({
		courseId: z.string().regex(COURSE_ID_RE),
		forceRefresh: z.boolean().optional(),
	})
	.strict();
const AnnouncementParamsSchema = z
	.object({
		courseId: z.string().regex(COURSE_ID_RE),
		informationId: z.string().regex(NUMERIC_ID_RE),
		forceRefresh: z.boolean().optional(),
	})
	.strict();
const ReportParamsSchema = z
	.object({
		courseId: z.string().regex(COURSE_ID_RE),
		reportId: z.string().regex(NUMERIC_ID_RE),
		forceRefresh: z.boolean().optional(),
	})
	.strict();
const MaterialParamsSchema = z
	.object({
		courseId: z.string().regex(COURSE_ID_RE),
		materialId: z.string().regex(NUMERIC_ID_RE),
		forceRefresh: z.boolean().optional(),
	})
	.strict();
const TestParamsSchema = z
	.object({
		courseId: z.string().regex(COURSE_ID_RE),
		examinationId: z.string().regex(NUMERIC_ID_RE),
		forceRefresh: z.boolean().optional(),
	})
	.strict();
const AttachmentParamsSchema = z
	.object({
		attachmentRef: z.string().min(5).max(300),
		pageStart: z.number().int().positive().optional(),
		pageEnd: z.number().int().positive().optional(),
		maxChars: z.number().int().positive().max(100_000).optional(),
		forceRefresh: z.boolean().optional(),
	})
	.strict();

const RpcBodySchema = z.object({
	method: z.enum([
		"status",
		"listCourses",
		"listTasks",
		"getCourse",
		"getAnnouncement",
		"getReport",
		"getMaterial",
		"getTest",
		"getAttachment",
		"daemonShutdown",
	]),
	params: z.record(z.string(), z.unknown()).optional().default({}),
	client: z.string().max(64).optional().default("local"),
});

export interface StartDaemonOptions {
	port?: number;
	configDir?: string;
	expectedExtensionId?: string;
	pairingSecret?: string;
	localApiToken?: string;
	writeStateFiles?: boolean;
	minRequestIntervalMs?: number;
	handshakeTimeoutMs?: number;
	opTimeoutMs?: number;
	maxAttachmentBytes?: number;
}

export interface RunningDaemon {
	port: number;
	host: string;
	configDir: string;
	localApiToken: string;
	pairingSecret: string;
	bridgeServer: BridgeServer;
	service: UtolService;
	close(): Promise<void>;
}

function isAllowedHostHeader(hostHeader: string | undefined, expectedPort: number): boolean {
	if (!hostHeader) return false;
	const normalized = hostHeader.trim().toLowerCase();
	return normalized === `127.0.0.1:${expectedPort}` || normalized === `localhost:${expectedPort}`;
}

function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > maxBytes) {
				req.destroy();
				reject(new Error("Request body too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const text = Buffer.concat(chunks).toString("utf8");
				resolve(text ? JSON.parse(text) : {});
			} catch (err) {
				reject(err);
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const json = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	res.end(json);
}

export async function startDaemonServer(options: StartDaemonOptions = {}): Promise<RunningDaemon> {
	const configDir = getConfigDir(options.configDir);
	const writeStateFiles = options.writeStateFiles ?? true;
	const instanceId = crypto.randomUUID();
	const releaseLock = writeStateFiles
		? await acquireDaemonLock(configDir, instanceId)
		: async () => {};

	try {
		const pairingSecret = options.pairingSecret ?? (await loadOrCreatePairingSecret(configDir));
		const localApiToken = options.localApiToken ?? crypto.randomBytes(24).toString("hex");
		const expectedExtensionId = options.expectedExtensionId ?? DEFAULT_EXTENSION_ID;
		const requestedPort = options.port ?? DEFAULT_DAEMON_PORT;

		let boundPort = requestedPort;
		let shutdownRequested = false;

		const bridgeServer = new BridgeServer({
			pairingSecret,
			expectedExtensionId,
			getBoundPort: () => boundPort,
			handshakeTimeoutMs: options.handshakeTimeoutMs,
			opTimeoutMs: options.opTimeoutMs,
			maxAttachmentBytes: options.maxAttachmentBytes,
		});
		const service = new UtolService(bridgeServer, {
			configDir,
			minRequestIntervalMs: options.minRequestIntervalMs,
		});

		const server = http.createServer(async (req, res) => {
			if (!isAllowedHostHeader(req.headers.host, boundPort) || req.headers.origin !== undefined) {
				sendJson(res, 403, { ok: false, error: { code: "FORBIDDEN_ACTION", message: "Forbidden Host or Origin" } });
				return;
			}

			if (req.method === "GET" && req.url === "/health") {
				sendJson(res, 200, { ok: true, service: "utol-daemon", instanceId });
				return;
			}

			if (req.method === "POST" && req.url === "/rpc") {
				const authHeader = req.headers.authorization ?? "";
				const expectedHeader = `Bearer ${localApiToken}`;
				if (!timingSafeEqualStrings(authHeader, expectedHeader)) {
					sendJson(res, 401, { ok: false, error: { code: "FORBIDDEN_ACTION", message: "Unauthorized" } });
					return;
				}

				let bodyRaw: unknown;
				try {
					bodyRaw = await readJsonBody(req);
				} catch {
					sendJson(res, 400, { ok: false, error: { code: "PARSE_ERROR", message: "Invalid JSON body" } });
					return;
				}

				const parsedBody = RpcBodySchema.safeParse(bodyRaw);
				if (!parsedBody.success) {
					sendJson(res, 400, {
						ok: false,
						error: { code: "FORBIDDEN_ACTION", message: "Invalid RPC method or payload" },
					});
					return;
				}

				const { method, params, client } = parsedBody.data;
				const parseParams = <T>(schema: z.ZodType<T>): T => {
					const parsed = schema.safeParse(params);
					if (!parsed.success) {
						throw new UtolError("FORBIDDEN_ACTION", `Invalid parameters for RPC method ${method}`);
					}
					return parsed.data;
				};

				try {
					let result: unknown;
					switch (method) {
						case "status":
							parseParams(EmptyParamsSchema);
							result = await service.status(client);
							break;
						case "listCourses":
							result = await service.listCourses(parseParams(ListCoursesParamsSchema), client);
							break;
						case "listTasks":
							result = await service.listTasks(parseParams(ListTasksParamsSchema), client);
							break;
						case "getCourse":
							result = await service.getCourse(parseParams(CourseParamsSchema), client);
							break;
						case "getAnnouncement":
							result = await service.getAnnouncement(
								parseParams(AnnouncementParamsSchema),
								client,
							);
							break;
						case "getReport":
							result = await service.getReport(parseParams(ReportParamsSchema), client);
							break;
						case "getMaterial":
							result = await service.getMaterial(parseParams(MaterialParamsSchema), client);
							break;
						case "getTest":
							result = await service.getTest(parseParams(TestParamsSchema), client);
							break;
						case "getAttachment":
							result = await service.getAttachment(parseParams(AttachmentParamsSchema), client);
							break;
						case "daemonShutdown":
							parseParams(EmptyParamsSchema);
							result = { stopping: true };
							shutdownRequested = true;
							break;
					}
					sendJson(res, 200, { ok: true, result });
					if (shutdownRequested) {
						setImmediate(() => {
							void close();
						});
					}
				} catch (err) {
					const safe = toSafeErrorPayload(err);
					const httpStatus = err instanceof UtolError && err.code === "FORBIDDEN_ACTION" ? 403 : 200;
					sendJson(res, httpStatus, { ok: false, error: safe });
				}
				return;
			}

			sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Not found" } });
		});

		server.on("upgrade", (req, socket, head) => {
			if (!isAllowedHostHeader(req.headers.host, boundPort)) {
				socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			bridgeServer.handleUpgrade(req, socket, head);
		});

		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(requestedPort, DEFAULT_DAEMON_HOST, () => {
				server.off("error", reject);
				resolve();
			});
		});

		const address = server.address() as AddressInfo;
		boundPort = address.port;

		const statePath = path.join(configDir, "daemon.json");
		if (writeStateFiles) {
			const startedAt = new Date().toISOString();
			const state: DaemonRuntimeState = {
				pid: process.pid,
				host: DEFAULT_DAEMON_HOST,
				port: boundPort,
				instanceId,
				startedAt,
				tokenHash: hashPairingToken(pairingSecret),
				localApiToken,
			};
			await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
			await updateDaemonLockMetadata(configDir, {
				pid: process.pid,
				port: boundPort,
				instanceId,
				startedAt,
			});
		}

		let closed = false;
		const close = async () => {
			if (closed) return;
			closed = true;
			await bridgeServer.close();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			if (writeStateFiles) {
				try {
					const cur = JSON.parse(await fs.readFile(statePath, "utf8")) as { pid?: number };
					if (cur.pid === process.pid) {
						await fs.rm(statePath, { force: true });
					}
				} catch {
					// ignore
				}
			}
			await releaseLock();
		};

		return {
			port: boundPort,
			host: DEFAULT_DAEMON_HOST,
			configDir,
			localApiToken,
			pairingSecret,
			bridgeServer,
			service,
			close,
		};
	} catch (err) {
		await releaseLock();
		throw err;
	}
}
