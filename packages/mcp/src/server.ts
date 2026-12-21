import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	COURSE_ID_RE,
	formatAnnouncementMarkdown,
	formatAttachmentMarkdown,
	formatCourseDetailMarkdown,
	formatCoursesMarkdown,
	formatMaterialMarkdown,
	formatReportMarkdown,
	formatStatusMarkdown,
	formatTasksMarkdown,
	formatTestMarkdown,
	KIKAN_CD_RE,
	NUMERIC_ID_RE,
	toSafeErrorPayload,
	YEAR_RE,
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
import { ensureDaemonClient, type DaemonRpcClient } from "@utol-pp/daemon";
import { z } from "zod";

const READ_ONLY_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};

export interface CreateMcpServerOptions {
	getClient?: () => Promise<DaemonRpcClient>;
	clientName?: string;
}

function textAndJsonResponse(markdown: string, data: unknown) {
	return {
		content: [
			{
				type: "text" as const,
				text: `${markdown}\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``,
			},
		],
	};
}

function errorToolResponse(err: unknown) {
	const safe = toSafeErrorPayload(err);
	return {
		isError: true,
		content: [
			{
				type: "text" as const,
				text: JSON.stringify(safe, null, 2),
			},
		],
	};
}

export function createUtolMcpServer(options: CreateMcpServerOptions = {}): McpServer {
	const server = new McpServer({
		name: "utol-mcp",
		version: "0.1.0",
	});

	const getClient = options.getClient ?? (() => ensureDaemonClient());
	const clientName = options.clientName ?? "utol-mcp";

	server.registerTool(
		"utol_status",
		{
			title: "UTOL Status",
			description: "UTOL AI Bridge の接続状態・認証状態・Remote 公開状態を確認します。",
			inputSchema: {},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async () => {
			try {
				const client = await getClient();
				const res = await client.call<UtolStatusResponse>("status", {}, clientName);
				return textAndJsonResponse(formatStatusMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_list_courses",
		{
			title: "UTOL List Courses",
			description: "UTOL の履修コース一覧（曜日時限・集中講義・科目メモ含む）を取得します。",
			inputSchema: {
				year: z.string().regex(YEAR_RE).optional().describe("履修年度 (4桁 YYYY)"),
				term: z
					.string()
					.regex(KIKAN_CD_RE)
					.optional()
					.describe("学期コード (空=全期間, 0A=S1, 0B=S2, 0C=A1, 0D=A2, 0E=W)"),
				all: z.boolean().optional().describe("/lms/task の全コース選択肢も統合する"),
				forceRefresh: z.boolean().optional().describe("TTL キャッシュを無視して再取得する"),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<ListCoursesResult>("listCourses", args, clientName);
				return textAndJsonResponse(formatCoursesMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_list_tasks",
		{
			title: "UTOL List Tasks",
			description: "全コース横断の課題・テスト・アンケート一覧（期限順・フィルタ対応）を取得します。",
			inputSchema: {
				dueWithinDays: z.number().int().positive().max(365).optional().describe("今後 N 日以内の締切に絞る"),
				type: z.enum(["report", "examination", "survey", "all"]).optional().describe("種別フィルタ"),
				unsubmittedOnly: z.boolean().optional().describe("未提出・未解答のみに絞る"),
				forceRefresh: z.boolean().optional(),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<ListTasksResult>("listTasks", args, clientName);
				return textAndJsonResponse(formatTasksMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_get_course",
		{
			title: "UTOL Get Course",
			description: "指定コースのお知らせ・教材一覧・レポート一覧・テスト一覧を取得します。",
			inputSchema: {
				courseId: z.string().regex(COURSE_ID_RE).describe("UTOL のコース ID (idnumber)"),
				forceRefresh: z.boolean().optional(),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<CourseDetailParseResult>("getCourse", args, clientName);
				return textAndJsonResponse(formatCourseDetailMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_get_announcement",
		{
			title: "UTOL Get Announcement",
			description: "コース内お知らせの詳細本文を取得します。",
			inputSchema: {
				courseId: z.string().regex(COURSE_ID_RE),
				informationId: z.string().regex(NUMERIC_ID_RE),
				forceRefresh: z.boolean().optional(),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<AnnouncementDetailParseResult>(
					"getAnnouncement",
					args,
					clientName,
				);
				return textAndJsonResponse(formatAnnouncementMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_get_report",
		{
			title: "UTOL Get Report",
			description: "レポート課題の詳細（問題文 Markdown・締切・AI 利用範囲・添付一覧）を取得します。",
			inputSchema: {
				courseId: z.string().regex(COURSE_ID_RE),
				reportId: z.string().regex(NUMERIC_ID_RE),
				forceRefresh: z.boolean().optional(),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<ReportDetailParseResult & { statusText?: string }>(
					"getReport",
					args,
					clientName,
				);
				return textAndJsonResponse(formatReportMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_get_material",
		{
			title: "UTOL Get Material",
			description: "教材の説明文と配布ファイル／外部リンク一覧を取得します。",
			inputSchema: {
				courseId: z.string().regex(COURSE_ID_RE),
				materialId: z.string().regex(NUMERIC_ID_RE),
				forceRefresh: z.boolean().optional(),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<CourseMaterialItem & { courseId: string }>(
					"getMaterial",
					args,
					clientName,
				);
				return textAndJsonResponse(formatMaterialMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_get_test",
		{
			title: "UTOL Get Test",
			description:
				"テスト概要と、受験済みで結果リンク (takeresult) が存在する場合のみ安全に閲覧可能な設問・解答・解説を取得します。",
			inputSchema: {
				courseId: z.string().regex(COURSE_ID_RE),
				examinationId: z.string().regex(NUMERIC_ID_RE),
				forceRefresh: z.boolean().optional(),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<{
					summary: CourseTestSummary;
					result: TestResultParseResult | null;
					note?: string;
				}>("getTest", args, clientName);
				return textAndJsonResponse(formatTestMarkdown(res), res);
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	server.registerTool(
		"utol_get_attachment",
		{
			title: "UTOL Get Attachment",
			description:
				"添付ファイル（mat:... / rep:...）をローカルキャッシュに保存し、PDF テキスト（ページ範囲指定可）・画像・テキスト資料を返却します。",
			inputSchema: {
				attachmentRef: z.string().min(5).max(300).describe("mat:... または rep:... 形式の参照 ID"),
				pageStart: z.number().int().positive().optional().describe("PDF 開始ページ (1始まり)"),
				pageEnd: z.number().int().positive().optional().describe("PDF 終了ページ"),
				maxChars: z.number().int().positive().max(100_000).optional(),
				forceRefresh: z.boolean().optional(),
			},
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (args) => {
			try {
				const client = await getClient();
				const res = await client.call<AttachmentToolResult>("getAttachment", args, clientName);
				const { imageBase64, ...jsonMeta } = res;
				const content: Array<
					| { type: "text"; text: string }
					| { type: "image"; data: string; mimeType: string }
				> = [
					{
						type: "text",
						text: `${formatAttachmentMarkdown(res)}\n\n\`\`\`json\n${JSON.stringify(jsonMeta, null, 2)}\n\`\`\``,
					},
				];
				if (imageBase64) {
					content.push({
						type: "image",
						data: imageBase64,
						mimeType: res.mimeType,
					});
				}
				return { content };
			} catch (err) {
				return errorToolResponse(err);
			}
		},
	);

	return server;
}

export async function runStdioMcpServer(options?: CreateMcpServerOptions): Promise<void> {
	const server = createUtolMcpServer(options);
	const transport = new StdioServerTransport();
	await server.connect(transport);
}
