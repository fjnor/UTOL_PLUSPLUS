import {
	formatAnnouncementMarkdown,
	formatAttachmentMarkdown,
	formatCourseDetailMarkdown,
	formatCoursesMarkdown,
	formatMaterialMarkdown,
	formatReportMarkdown,
	formatStatusMarkdown,
	formatTasksMarkdown,
	formatTestMarkdown,
	toSafeErrorPayload,
	type AnnouncementDetailParseResult,
	type AttachmentToolResult,
	type CourseDetailParseResult,
	type CourseMaterialItem,
	type CourseTestSummary,
	type ListCoursesResult,
	type ListTasksResult,
	type ReportDetailParseResult,
	type TestResultParseResult,
	type UtolStatusResponse,
} from "@utol-pp/core";
import {
	connectExistingDaemon,
	DEFAULT_DAEMON_PORT,
	DEFAULT_EXTENSION_ID,
	ensureDaemonClient,
	getConfigDir,
	loadOrCreatePairingSecret,
	readDaemonState,
	type DaemonRpcClient,
} from "@utol-pp/daemon";

export interface CliIo {
	stdout: (text: string) => void;
	stderr: (text: string) => void;
}

const DEFAULT_IO: CliIo = {
	stdout: (s) => process.stdout.write(`${s}\n`),
	stderr: (s) => process.stderr.write(`${s}\n`),
};

function printHelp(io: CliIo): void {
	io.stdout(
		[
			"Usage: utol <command> [options]",
			"",
			"Commands:",
			"  status                                   Bridge・ログイン状態確認",
			"  courses [--year YYYY] [--term CD] [--all] 履修コース一覧",
			"  tasks [--due-within Nd] [--type T] [--unsubmitted-only] 課題・テスト一覧",
			"  course <courseId>                        コース詳細",
			"  announcement <courseId> <infoId>         お知らせ詳細",
			"  report <courseId> <reportId>             課題詳細",
			"  material <courseId> <materialId>         教材詳細",
			"  test <courseId> <examinationId>          テスト概要／結果",
			"  attachment <ref> [--pages A-B]           添付ファイル取得",
			"  pairing                                  Chrome 拡張用ペアリングトークン表示",
			"  daemon start|stop|status                 ローカルデーモン管理",
			"",
			"Global options:",
			"  --format md|json                         出力形式 (既定: md)",
			"  --refresh                                TTL キャッシュを無視して再取得",
			"  --config-dir <dir>                       設定ディレクトリの上書き",
		].join("\n"),
	);
}

interface ParsedCli {
	positionals: string[];
	flags: Map<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedCli {
	const positionals: string[] = [];
	const flags = new Map<string, string | boolean>();

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (!arg.startsWith("--")) {
			if (arg === "-h") {
				flags.set("help", true);
			} else {
				positionals.push(arg);
			}
			continue;
		}
		const eqIdx = arg.indexOf("=");
		if (eqIdx >= 0) {
			flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
			continue;
		}
		const name = arg.slice(2);
		if (
			name === "all" ||
			name === "unsubmitted" ||
			name === "unsubmitted-only" ||
			name === "refresh" ||
			name === "help"
		) {
			flags.set(name, true);
			continue;
		}
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags.set(name, next);
			i += 1;
		} else {
			flags.set(name, true);
		}
	}

	return { positionals, flags };
}

function parseDueWithin(val: string | boolean | undefined): number | undefined {
	if (typeof val !== "string") return undefined;
	const m = val.trim().match(/^(\d+)d?$/i);
	if (!m) throw new Error(`Invalid --due-within value: ${val}`);
	return Number(m[1]);
}

function parsePageRange(val: string | boolean | undefined): { pageStart?: number; pageEnd?: number } {
	if (typeof val !== "string") return {};
	const m = val.trim().match(/^(\d+)(?:-(\d+))?$/);
	if (!m) throw new Error(`Invalid --pages value: ${val}`);
	const start = Number(m[1]);
	const end = m[2] ? Number(m[2]) : start;
	return { pageStart: start, pageEnd: end };
}

function emitOutput(
	format: "md" | "json",
	data: unknown,
	renderMarkdown: () => string,
	io: CliIo,
): void {
	if (format === "json") {
		io.stdout(JSON.stringify(data, null, 2));
	} else {
		io.stdout(renderMarkdown());
	}
}

export async function runCli(
	argv: string[],
	deps?: {
		io?: CliIo;
		ensureClient?: (configDir?: string) => Promise<DaemonRpcClient>;
	},
): Promise<number> {
	const io = deps?.io ?? DEFAULT_IO;
	const { positionals, flags } = parseArgv(argv);
	const cmd = positionals[0];

	if (!cmd || flags.get("help")) {
		printHelp(io);
		return 0;
	}

	const formatRaw = flags.get("format");
	const format: "md" | "json" = formatRaw === "json" ? "json" : "md";
	const forceRefresh = flags.get("refresh") === true;
	const configDirArg = typeof flags.get("config-dir") === "string" ? (flags.get("config-dir") as string) : undefined;
	const configDir = getConfigDir(configDirArg);

	const getClient = deps?.ensureClient ?? ((dir?: string) => ensureDaemonClient({ configDir: dir }));

	try {
		if (cmd === "pairing") {
			const secret = await loadOrCreatePairingSecret(configDir);
			const state = await readDaemonState(configDir);
			const payload = {
				extensionId: DEFAULT_EXTENSION_ID,
				port: state?.port ?? DEFAULT_DAEMON_PORT,
				pairingToken: secret,
				configDir,
			};
			if (format === "json") {
				io.stdout(JSON.stringify(payload, null, 2));
			} else {
				io.stdout(
					[
						`Extension ID : ${payload.extensionId}`,
						`Local Port   : ${payload.port}`,
						`Pairing Token: ${payload.pairingToken}`,
						`Config Dir   : ${payload.configDir}`,
					].join("\n"),
				);
			}
			return 0;
		}

		if (cmd === "daemon") {
			const sub = positionals[1] ?? "status";
			if (sub === "status") {
				const existing = await connectExistingDaemon(configDir);
				const state = await readDaemonState(configDir);
				const out = { running: existing !== null, pid: state?.pid, port: state?.port, configDir };
				io.stdout(JSON.stringify(out, null, 2));
				return 0;
			}
			if (sub === "start") {
				await getClient(configDir);
				const state = await readDaemonState(configDir);
				io.stdout(JSON.stringify({ running: true, pid: state?.pid, port: state?.port }, null, 2));
				return 0;
			}
			if (sub === "stop") {
				const existing = await connectExistingDaemon(configDir);
				if (!existing) {
					io.stdout(JSON.stringify({ running: false, stopped: false }, null, 2));
					return 0;
				}
				await existing.call("daemonShutdown", {}, "utol-cli");
				io.stdout(JSON.stringify({ stopped: true }, null, 2));
				return 0;
			}
			throw new Error(`Unknown daemon subcommand: ${sub}`);
		}

		const client = await getClient(configDir);

		switch (cmd) {
			case "status": {
				const res = await client.call<UtolStatusResponse>("status", {}, "utol-cli");
				emitOutput(format, res, () => formatStatusMarkdown(res), io);
				return 0;
			}
			case "courses": {
				const res = await client.call<ListCoursesResult>(
					"listCourses",
					{
						...(typeof flags.get("year") === "string" ? { year: flags.get("year") } : {}),
						...(typeof flags.get("term") === "string" ? { term: flags.get("term") } : {}),
						...(flags.get("all") === true ? { all: true } : {}),
						...(forceRefresh ? { forceRefresh: true } : {}),
					},
					"utol-cli",
				);
				emitOutput(format, res, () => formatCoursesMarkdown(res), io);
				return 0;
			}
			case "tasks": {
				const dueWithinDays = parseDueWithin(flags.get("due-within"));
				const typeVal = flags.get("type");
				const unsubmittedOnly =
					flags.get("unsubmitted-only") === true || flags.get("unsubmitted") === true;
				const res = await client.call<ListTasksResult>(
					"listTasks",
					{
						...(dueWithinDays !== undefined ? { dueWithinDays } : {}),
						...(typeof typeVal === "string" ? { type: typeVal } : {}),
						...(unsubmittedOnly ? { unsubmittedOnly: true } : {}),
						...(forceRefresh ? { forceRefresh: true } : {}),
					},
					"utol-cli",
				);
				emitOutput(format, res, () => formatTasksMarkdown(res), io);
				return 0;
			}
			case "course": {
				const courseId = positionals[1];
				if (!courseId) throw new Error("Usage: utol course <courseId>");
				const res = await client.call<CourseDetailParseResult>(
					"getCourse",
					{ courseId, ...(forceRefresh ? { forceRefresh: true } : {}) },
					"utol-cli",
				);
				emitOutput(format, res, () => formatCourseDetailMarkdown(res), io);
				return 0;
			}
			case "announcement": {
				const [, courseId, informationId] = positionals;
				if (!courseId || !informationId) {
					throw new Error("Usage: utol announcement <courseId> <informationId>");
				}
				const res = await client.call<AnnouncementDetailParseResult>(
					"getAnnouncement",
					{ courseId, informationId, ...(forceRefresh ? { forceRefresh: true } : {}) },
					"utol-cli",
				);
				emitOutput(format, res, () => formatAnnouncementMarkdown(res), io);
				return 0;
			}
			case "report": {
				const [, courseId, reportId] = positionals;
				if (!courseId || !reportId) {
					throw new Error("Usage: utol report <courseId> <reportId>");
				}
				const res = await client.call<ReportDetailParseResult & { statusText?: string }>(
					"getReport",
					{ courseId, reportId, ...(forceRefresh ? { forceRefresh: true } : {}) },
					"utol-cli",
				);
				emitOutput(format, res, () => formatReportMarkdown(res), io);
				return 0;
			}
			case "material": {
				const [, courseId, materialId] = positionals;
				if (!courseId || !materialId) {
					throw new Error("Usage: utol material <courseId> <materialId>");
				}
				const res = await client.call<CourseMaterialItem & { courseId: string }>(
					"getMaterial",
					{ courseId, materialId, ...(forceRefresh ? { forceRefresh: true } : {}) },
					"utol-cli",
				);
				emitOutput(format, res, () => formatMaterialMarkdown(res), io);
				return 0;
			}
			case "test": {
				const [, courseId, examinationId] = positionals;
				if (!courseId || !examinationId) {
					throw new Error("Usage: utol test <courseId> <examinationId>");
				}
				const res = await client.call<{
					summary: CourseTestSummary;
					result: TestResultParseResult | null;
					note?: string;
				}>(
					"getTest",
					{ courseId, examinationId, ...(forceRefresh ? { forceRefresh: true } : {}) },
					"utol-cli",
				);
				emitOutput(format, res, () => formatTestMarkdown(res), io);
				return 0;
			}
			case "attachment": {
				const [, attachmentRef] = positionals;
				if (!attachmentRef) {
					throw new Error("Usage: utol attachment <attachmentRef> [--pages start-end]");
				}
				const pages = parsePageRange(flags.get("pages"));
				const res = await client.call<AttachmentToolResult>(
					"getAttachment",
					{
						attachmentRef,
						...pages,
						...(forceRefresh ? { forceRefresh: true } : {}),
					},
					"utol-cli",
				);
				const { imageBase64: _img, ...safe } = res;
				emitOutput(format, safe, () => formatAttachmentMarkdown(res), io);
				return 0;
			}
			default:
				throw new Error(`Unknown command: ${cmd}`);
		}
	} catch (err) {
		const safe = toSafeErrorPayload(err);
		io.stderr(format === "json" ? JSON.stringify(safe, null, 2) : `[${safe.code}] ${safe.message}`);
		return 1;
	}
}
