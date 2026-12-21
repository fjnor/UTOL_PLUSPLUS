#!/usr/bin/env node
import { DEFAULT_DAEMON_PORT } from "./config.js";
import { startDaemonServer } from "./server.js";

function parseArgs(argv: string[]): { port: number; configDir?: string } {
	let port = DEFAULT_DAEMON_PORT;
	let configDir: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--port" && argv[i + 1]) {
			const val = Number(argv[i + 1]);
			if (Number.isInteger(val) && val > 0 && val < 65536) {
				port = val;
			}
			i += 1;
		} else if (arg === "--config-dir" && argv[i + 1]) {
			configDir = argv[i + 1];
			i += 1;
		}
	}

	return { port, configDir };
}

const args = parseArgs(process.argv.slice(2));
const daemon = await startDaemonServer({
	port: args.port,
	configDir: args.configDir,
});

process.stderr.write(`utol-daemon listening on http://${daemon.host}:${daemon.port}\n`);

let stopping = false;
const shutdown = async () => {
	if (stopping) return;
	stopping = true;
	await daemon.close();
	process.exit(0);
};

process.on("SIGINT", () => {
	void shutdown();
});
process.on("SIGTERM", () => {
	void shutdown();
});
