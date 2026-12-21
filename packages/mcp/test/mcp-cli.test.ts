import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { runCli } from "../../cli/src/index.js";
import type { DaemonRpcClient } from "../../daemon/src/index.js";
import { createUtolMcpServer } from "../src/index.js";

describe("MCP server & CLI", () => {
	it("registers all 9 tools and executes tool calls over MCP transport", async () => {
		const fakeClient = {
			call: async (method: string) => {
				if (method === "status") {
					return {
						fetcher: { mode: "bridge", bridgeConnected: true, extensionVersion: "0.1.0" },
						authenticated: true,
						remoteEnabled: false,
					};
				}
				return {};
			},
		} as unknown as DaemonRpcClient;

		const server = createUtolMcpServer({ getClient: async () => fakeClient });
		const client = new Client({ name: "test-client", version: "0.1.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

		try {
			const toolsList = await client.listTools();
			const names = toolsList.tools.map((t) => t.name).sort();
			expect(names).toEqual([
				"utol_get_announcement",
				"utol_get_attachment",
				"utol_get_course",
				"utol_get_material",
				"utol_get_report",
				"utol_get_test",
				"utol_list_courses",
				"utol_list_tasks",
				"utol_status",
			]);

			const result = await client.callTool({ name: "utol_status", arguments: {} });
			expect(result.isError).toBeUndefined();
			const first = result.content[0] as { type: string; text: string };
			expect(first.type).toBe("text");
			expect(first.text).toContain("接続済み");
		} finally {
			await Promise.all([client.close(), server.close()]);
		}
	});

	it("runs CLI pairing and status commands cleanly", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "utol-cli-"));
		try {
			const out: string[] = [];
			const err: string[] = [];
			const io = {
				stdout: (s: string) => out.push(s),
				stderr: (s: string) => err.push(s),
			};

			const codePair = await runCli(["pairing", "--format", "json", "--config-dir", tmpDir], { io });
			expect(codePair).toBe(0);
			const parsedPair = JSON.parse(out.join("\n")) as { pairingToken: string; port: number };
			expect(parsedPair.pairingToken).toMatch(/^[0-9a-f]{64}$/);
			expect(parsedPair.port).toBe(19283);

			out.length = 0;
			const fakeClient = {
				call: async (method: string) => {
					if (method === "status") {
						return {
							fetcher: { mode: "bridge", bridgeConnected: true },
							authenticated: true,
							remoteEnabled: false,
						};
					}
					return {};
				},
			} as unknown as DaemonRpcClient;

			const codeStatus = await runCli(["status", "--format", "md", "--config-dir", tmpDir], {
				io,
				ensureClient: async () => fakeClient,
			});
			expect(codeStatus).toBe(0);
			expect(out.join("\n")).toContain("接続済み");
			expect(err).toHaveLength(0);

			let capturedTasksParams: Record<string, unknown> | undefined;
			const tasksClient = {
				call: async (_method: string, params: Record<string, unknown>) => {
					capturedTasksParams = params;
					return { tasks: [], totalUnfiltered: 0, untrustedExternalContent: true };
				},
			} as unknown as DaemonRpcClient;

			const codeTasks = await runCli(
				["tasks", "--unsubmitted-only", "--format", "json", "--config-dir", tmpDir],
				{ io, ensureClient: async () => tasksClient },
			);
			expect(codeTasks).toBe(0);
			expect(capturedTasksParams?.unsubmittedOnly).toBe(true);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
