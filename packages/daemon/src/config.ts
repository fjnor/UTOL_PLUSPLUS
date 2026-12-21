import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_DAEMON_PORT = 19283;
export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_EXTENSION_ID = "cmjjjegcjidppdopphenphocopbadeif";

export interface DaemonRuntimeState {
	pid: number;
	host: string;
	port: number;
	instanceId?: string;
	startedAt: string;
	tokenHash: string;
	localApiToken: string;
}

export interface DaemonLockData {
	pid: number;
	startedAt: string;
	instanceId?: string;
	port?: number;
}

export function computeExtensionIdFromPublicKey(base64Key: string): string {
	const der = Buffer.from(base64Key, "base64");
	const hexPrefix = crypto.createHash("sha256").update(der).digest("hex").slice(0, 32);
	return [...hexPrefix].map((ch) => String.fromCharCode(97 + Number.parseInt(ch, 16))).join("");
}

export function getConfigDir(overrideDir?: string): string {
	return overrideDir || process.env.UTOL_CONFIG_DIR || path.join(os.homedir(), ".utol-ai");
}

export async function ensureConfigDir(configDir: string): Promise<void> {
	await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
	try {
		await fs.chmod(configDir, 0o700);
	} catch {
		// ignore on filesystems without POSIX chmod (e.g. Windows/NTFS)
	}
}

export async function loadOrCreatePairingSecret(configDir: string): Promise<string> {
	await ensureConfigDir(configDir);
	const secretPath = path.join(configDir, "secret.key");
	try {
		const existing = (await fs.readFile(secretPath, "utf8")).trim();
		if (/^[0-9a-f]{64}$/i.test(existing)) {
			return existing.toLowerCase();
		}
	} catch {
		// create below
	}

	const generated = crypto.randomBytes(32).toString("hex");
	try {
		await fs.writeFile(secretPath, `${generated}\n`, { mode: 0o600, flag: "wx" });
		return generated;
	} catch {
		// Concurrent writer won the race; read back
		const raced = (await fs.readFile(secretPath, "utf8")).trim().toLowerCase();
		if (/^[0-9a-f]{64}$/.test(raced)) return raced;
		await fs.writeFile(secretPath, `${generated}\n`, { mode: 0o600 });
		return generated;
	}
}

export function hashPairingToken(secret: string): string {
	return crypto.createHash("sha256").update(secret).digest("hex");
}

export function hmacSha256Hex(secret: string, message: string): string {
	return crypto.createHmac("sha256", Buffer.from(secret, "utf8")).update(message, "utf8").digest("hex");
}

export function timingSafeEqualHex(aHex: string, bHex: string): boolean {
	if (!/^[0-9a-f]{64}$/i.test(aHex) || !/^[0-9a-f]{64}$/i.test(bHex)) {
		return false;
	}
	const bufA = Buffer.from(aHex, "hex");
	const bufB = Buffer.from(bHex, "hex");
	return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
	const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
	const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
	return crypto.timingSafeEqual(digestA, digestB);
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists even if owned by another privilege level
		if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
		return false;
	}
}

export async function readDaemonState(configDir: string): Promise<DaemonRuntimeState | null> {
	try {
		const raw = await fs.readFile(path.join(configDir, "daemon.json"), "utf8");
		const parsed = JSON.parse(raw) as Partial<DaemonRuntimeState>;
		if (
			typeof parsed.pid === "number" &&
			typeof parsed.port === "number" &&
			typeof parsed.host === "string" &&
			typeof parsed.localApiToken === "string" &&
			typeof parsed.tokenHash === "string"
		) {
			return parsed as DaemonRuntimeState;
		}
		return null;
	} catch {
		return null;
	}
}

async function isLiveUtolDaemon(
	port: number | undefined,
	expectedInstanceId?: string,
): Promise<"alive" | "dead" | "unknown"> {
	if (!port || !Number.isInteger(port) || port <= 0) return "dead";
	try {
		const res = await fetch(`http://127.0.0.1:${port}/health`, {
			signal: AbortSignal.timeout(3500),
		});
		if (!res.ok) return "dead";
		const body = (await res.json()) as { ok?: boolean; service?: string; instanceId?: string };
		if (!body.ok || body.service !== "utol-daemon") return "dead";
		if (expectedInstanceId && body.instanceId !== expectedInstanceId) {
			return "dead";
		}
		return "alive";
	} catch (err) {
		if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
			return "unknown";
		}
		return "dead";
	}
}

export async function updateDaemonLockMetadata(
	configDir: string,
	data: DaemonLockData,
): Promise<void> {
	const lockPath = path.join(configDir, "daemon.lock");
	try {
		const current = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid?: number };
		if (current.pid === process.pid) {
			await fs.writeFile(lockPath, JSON.stringify(data), { mode: 0o600 });
		}
	} catch {
		// ignore if lock no longer owned
	}
}

export async function acquireDaemonLock(
	configDir: string,
	instanceId?: string,
): Promise<() => Promise<void>> {
	await ensureConfigDir(configDir);
	const lockPath = path.join(configDir, "daemon.lock");

	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const lockPayload: DaemonLockData = {
				pid: process.pid,
				startedAt: new Date().toISOString(),
				...(instanceId ? { instanceId } : {}),
			};
			await fs.writeFile(lockPath, JSON.stringify(lockPayload), { mode: 0o600, flag: "wx" });
			return async () => {
				try {
					const current = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid?: number };
					if (current.pid === process.pid) {
						await fs.rm(lockPath, { force: true });
					}
				} catch {
					// ignore cleanup error
				}
			};
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw err;

			let stale = false;
			let existing: Partial<DaemonLockData> = {};
			try {
				existing = JSON.parse(await fs.readFile(lockPath, "utf8")) as Partial<DaemonLockData>;
			} catch {
				stale = true;
			}

			if (!stale) {
				if (!existing.pid || !isProcessAlive(existing.pid)) {
					stale = true;
				} else {
					const state = await readDaemonState(configDir);
					const probePort = existing.port ?? (state?.pid === existing.pid ? state.port : undefined);
					const probeInstanceId =
						existing.instanceId ??
						(state?.pid === existing.pid ? state.instanceId : undefined);
					const probeResult = await isLiveUtolDaemon(probePort, probeInstanceId);
					if (probeResult === "alive" || probeResult === "unknown") {
						throw new Error("Another utol-daemon process is already running");
					}

					const startedMs = existing.startedAt ? Date.parse(existing.startedAt) : Number.NaN;
					const isOldLock = !Number.isFinite(startedMs) || Date.now() - startedMs > 10_000;
					if (isOldLock) {
						// PID alive but not responding as utol-daemon and past startup grace -> stale PID reuse
						stale = true;
					}
				}
			}

			if (stale) {
				await fs.rm(lockPath, { force: true });
				continue;
			}
			throw new Error("Another utol-daemon process is already running");
		}
	}

	throw new Error("Failed to acquire utol-daemon lock");
}
