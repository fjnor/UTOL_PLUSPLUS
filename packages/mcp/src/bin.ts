#!/usr/bin/env node
import { runStdioMcpServer } from "./server.js";

try {
	await runStdioMcpServer();
} catch (err) {
	const msg = err instanceof Error ? err.message : String(err);
	process.stderr.write(`utol-mcp fatal error: ${msg}\n`);
	process.exit(1);
}
