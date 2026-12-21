import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UtolError, type ErrorCode } from "@utol-pp/core";
import { getConfigDir, isProcessAlive, readDaemonState } from "./config.js";

export interface DaemonRpcResponse<T> {
	ok: boolean;
	result?: T;
	error?: {
		code: ErrorCode;
		message: string;
		detail?: string;
		retryable?: boolean;
	};
}

export class DaemonRpcClient {
	constructor(
		public readonly baseUrl: string,
		private readonly localApiToken: string,
	) {}

	async health(): Promise<boolean> {
		try {
			const res = await fetch(`${this.baseUrl}/health`, {
				signal: AbortSignal.timeout(1500),
			});
			return res.ok;
		} catch {
			return false;
		}
	}

	async call<T>(
		method: string,
		params: Record<string, unknown> = {},
		client = "local",
	): Promise<T> {
		const res = await fetch(`${this.baseUrl}/rpc`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${this.localApiToken}`,
			},
			body: JSON.stringify({ method, params, client }),
			signal: AbortSignal.timeout(120_000),
		});

		const body = (await res.json()) as DaemonRpcResponse<T>;
		if (!body.ok || body.error) {
			const code = body.error?.code ?? "UPSTREAM_ERROR";
			throw new UtolError(code, body.error?.message ?? "Daemon RPC error", {
				detail: body.error?.detail,
				retryable: body.error?.retryable,
			});
		}
		return body.result as T;
	}
}

export async function connectExistingDaemon(configDirOverride?: string): Promise<DaemonRpcClient | null> {
	const envUrl = process.env.UTOL_DAEMON_URL;
	const envToken = process.env.UTOL_DAEMON_TOKEN;
	if (envUrl && envToken) {
		const client = new DaemonRpcClient(envUrl.replace(/\/+$/, ""), envToken);
		if (await client.health()) return client;
	}

	const configDir = getConfigDir(configDirOverride);
	const state = await readDaemonState(configDir);
	if (!state) return null;
	if (!isProcessAlive(state.pid) && !process.env.UTOL_DAEMON_URL) {
		return null;
	}

	const client = new DaemonRpcClient(`http://${state.host}:${state.port}`, state.localApiToken);
	if (await client.health()) return client;
	return null;
}

export async function ensureDaemonClient(options?: {
	configDir?: string;
	port?: number;
	daemonBinPath?: string;
}): Promise<DaemonRpcClient> {
	const existing = await connectExistingDaemon(options?.configDir);
	if (existing) return existing;

	if (process.env.UTOL_DAEMON_URL) {
		throw new UtolError(
			"BRIDGE_OFFLINE",
			"Configured UTOL_DAEMON_URL is not reachable (auto-spawn skipped)",
		);
	}

	const configDir = getConfigDir(options?.configDir);
	const currentFile = fileURLToPath(import.meta.url);
	const binPath = options?.daemonBinPath ?? path.join(path.dirname(currentFile), "bin.js");
	try {
		await fs.access(binPath);
	} catch (err) {
		throw new UtolError("BRIDGE_OFFLINE", `utol-daemon binary not found at ${binPath}`, {
			cause: err,
		});
	}

	const args = [binPath];
	if (options?.port) args.push("--port", String(options.port));

	const child = spawn(process.execPath, args, {
		detached: true,
		windowsHide: true,
		stdio: "ignore",
		env: {
			...process.env,
			...(options?.configDir ? { UTOL_CONFIG_DIR: options.configDir } : {}),
		},
	});
	child.unref();

	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const client = await connectExistingDaemon(configDir);
		if (client) return client;
		await new Promise((r) => setTimeout(r, 150));
	}

	throw new UtolError("BRIDGE_OFFLINE", "Timed out waiting for utol-daemon startup");
}
