import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
	computeAttachmentCachePath,
	decodeContentDispositionFilename,
	DEFAULT_TEXT_CHUNK_CHARS,
	detectMimeFromMagicBytes,
	extractOfficeXmlText,
	extractPdfPages,
	extractUuidFromObjectName,
	hasAttachmentDisposition,
	MAX_ATTACHMENT_BYTES,
	MAX_MCP_IMAGE_BYTES,
	parseAttachmentRef,
	writeAttachmentCacheAtomic,
} from "./attachments.js";
import { buildAllowlistedOperationUrl } from "./allowlist.js";
import { toSafeErrorPayload, UtolError } from "./errors.js";
import type { FetcherStatus, UtolFetcher } from "./fetcher.js";
import {
	BridgeOperationSchema,
	TEMP_FILE_ID_RE,
	type BridgeOperation,
	type UtolHttpOperation,
} from "./operations.js";
import {
	parseAnnouncementFragmentHtml,
	type AnnouncementDetailParseResult,
} from "./parsers/announcement.js";
import {
	parseCourseHtml,
	type CourseDetailParseResult,
	type CourseMaterialItem,
	type CourseTestSummary,
} from "./parsers/course.js";
import { parseReportHtml, type ReportDetailParseResult } from "./parsers/report.js";
import { parseTasksHtml, type UtolTaskItem, type UtolTaskKind } from "./parsers/tasks.js";
import { parseTestResultHtml, type TestResultParseResult } from "./parsers/test-result.js";
import { parseTimetableHtml, type TimetableCourseItem } from "./parsers/timetable.js";

const TTL_LONG_MS = 5 * 60 * 1000;
const TTL_SHORT_MS = 2 * 60 * 1000;
const MAX_CONCURRENCY = 2;
const MIN_REQUEST_INTERVAL_MS = 300;
const MAX_MARKDOWN_OUTPUT_CHARS = 30_000;

interface CacheEntry<T> {
	expiresAt: number;
	value: T;
}

class RequestScheduler {
	private active = 0;
	private lastStartAt = 0;
	private readonly queue: Array<() => void> = [];

	constructor(
		private readonly maxConcurrent: number,
		private readonly minIntervalMs: number,
	) {}

	async schedule<T>(fn: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			const now = Date.now();
			const waitMs = Math.max(0, this.lastStartAt + this.minIntervalMs - now);
			if (waitMs > 0) {
				await new Promise((resolve) => setTimeout(resolve, waitMs));
			}
			this.lastStartAt = Date.now();
			return await fn();
		} finally {
			this.release();
		}
	}

	private acquire(): Promise<void> {
		if (this.active < this.maxConcurrent) {
			this.active += 1;
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			this.queue.push(() => {
				this.active += 1;
				resolve();
			});
		});
	}

	private release(): void {
		this.active = Math.max(0, this.active - 1);
		const next = this.queue.shift();
		if (next) next();
	}
}

export interface UtolServiceOptions {
	configDir: string;
	minRequestIntervalMs?: number;
}

export interface UtolStatusResponse {
	fetcher: FetcherStatus;
	authenticated: boolean;
	remoteEnabled: boolean;
	authNote?: string;
}

export interface ListCoursesResult {
	year?: string;
	termCode?: string;
	courses: TimetableCourseItem[];
	importantNoticeMarkdown?: string;
	warnings: string[];
	untrustedExternalContent: true;
}

export interface ListTasksResult {
	tasks: UtolTaskItem[];
	totalUnfiltered: number;
	filterWarning?: string;
	untrustedExternalContent: true;
}

export interface AttachmentToolResult {
	attachmentRef: string;
	courseId: string;
	fileName: string;
	localPath: string;
	sizeBytes: number;
	mimeType: string;
	cached: boolean;
	virusScanUnavailable: boolean;
	warnings: string[];
	textContent?: string;
	pdfMeta?: {
		totalPages: number;
		pageStart: number;
		pageEnd: number;
		truncated: boolean;
		nextPageStart?: number;
		likelyScannedPdf: boolean;
	};
	imageBase64?: string;
	untrustedExternalContent: true;
}

function truncateMarkdown(text: string, maxChars = MAX_MARKDOWN_OUTPUT_CHARS): {
	text: string;
	truncated: boolean;
} {
	if (text.length <= maxChars) return { text, truncated: false };
	return {
		text: `${text.slice(0, maxChars)}\n\n[...本文が長いため ${maxChars} 文字で打ち切りました...]`,
		truncated: true,
	};
}

function parseUtolJstDate(dateStr?: string): number | undefined {
	if (!dateStr) return undefined;
	const match = dateStr.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
	if (!match) return undefined;
	const [, y, m, d, hh = "23", mm = "59"] = match;
	const iso = `${y}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}T${hh.padStart(2, "0")}:${mm.padStart(2, "0")}:00+09:00`;
	const ts = Date.parse(iso);
	return Number.isNaN(ts) ? undefined : ts;
}

export class UtolService {
	private readonly cache = new Map<string, CacheEntry<unknown>>();
	private readonly tempFileCache = new Map<string, { fileId: string; expiresAt: number }>();
	private readonly tempFileInflight = new Map<string, Promise<string>>();
	private readonly scheduler: RequestScheduler;

	constructor(
		private readonly fetcher: UtolFetcher,
		private readonly options: UtolServiceOptions,
	) {
		this.scheduler = new RequestScheduler(
			MAX_CONCURRENCY,
			options.minRequestIntervalMs ?? MIN_REQUEST_INTERVAL_MS,
		);
	}

	private get cacheRootDir(): string {
		return path.join(this.options.configDir, "cache");
	}

	private get auditLogPath(): string {
		return path.join(this.options.configDir, "audit.log");
	}

	private async appendAuditLog(entry: {
		client: string;
		tool: string;
		courseId?: string;
		contentId?: string;
		attachmentHash?: string;
		status: "ok" | "error";
		errorCode?: string;
	}): Promise<void> {
		try {
			await fs.mkdir(this.options.configDir, { recursive: true, mode: 0o700 });
			const line = JSON.stringify({
				ts: new Date().toISOString(),
				...entry,
			});
			await fs.appendFile(this.auditLogPath, `${line}\n`, { mode: 0o600 });
		} catch {
			// audit logging failure must not crash read operations
		}
	}

	private getCached<T>(key: string, forceRefresh?: boolean): T | undefined {
		if (forceRefresh) return undefined;
		const hit = this.cache.get(key);
		if (!hit) return undefined;
		if (Date.now() > hit.expiresAt) {
			this.cache.delete(key);
			return undefined;
		}
		return hit.value as T;
	}

	private setCached<T>(key: string, value: T, ttlMs: number): T {
		this.cache.set(key, {
			expiresAt: Date.now() + ttlMs,
			value,
		});
		return value;
	}

	private assertHttpOk(status: number): void {
		if (status >= 200 && status < 300) return;
		if (status === 404) {
			throw new UtolError("NOT_FOUND", "UTOL returned HTTP 404");
		}
		if (status === 401 || status === 403) {
			throw new UtolError("AUTH_REQUIRED", `UTOL returned HTTP ${status}`);
		}
		if (status === 429) {
			throw new UtolError("RATE_LIMITED", "UTOL returned HTTP 429");
		}
		throw new UtolError("UPSTREAM_ERROR", `UTOL returned HTTP ${status}`);
	}

	private validateHttpOperation(op: UtolHttpOperation): UtolHttpOperation {
		const parsed = BridgeOperationSchema.safeParse(op);
		if (!parsed.success || parsed.data.op === "getCourseMemos") {
			throw new UtolError("FORBIDDEN_ACTION", "Operation failed schema validation");
		}
		buildAllowlistedOperationUrl(parsed.data);
		return parsed.data;
	}

	private async fetchTextVerified(op: UtolHttpOperation) {
		const verifiedOp = this.validateHttpOperation(op);
		const res = await this.scheduler.schedule(() => this.fetcher.fetchText(verifiedOp));
		this.assertHttpOk(res.status);
		return res;
	}

	private async fetchBinaryVerified(op: UtolHttpOperation) {
		const verifiedOp = this.validateHttpOperation(op);
		const res = await this.scheduler.schedule(() => this.fetcher.fetchBinary(verifiedOp));
		this.assertHttpOk(res.status);
		return res;
	}

	private async safeGetCourseMemos(courseIds: string[]): Promise<Record<string, string>> {
		if (courseIds.length === 0) return {};
		try {
			const op: BridgeOperation = { op: "getCourseMemos", params: { courseIds } };
			const parsed = BridgeOperationSchema.safeParse(op);
			if (!parsed.success) return {};
			return await this.fetcher.getCourseMemos([...new Set(courseIds)]);
		} catch {
			return {};
		}
	}

	async status(client = "local"): Promise<UtolStatusResponse> {
		const fetcherStatus = await this.fetcher.getStatus();
		if (fetcherStatus.mode === "none" || !fetcherStatus.bridgeConnected) {
			await this.appendAuditLog({ client, tool: "utol_status", status: "ok" });
			return {
				fetcher: fetcherStatus,
				authenticated: false,
				remoteEnabled: false,
				authNote: "Chrome extension bridge is offline",
			};
		}

		try {
			const res = await this.fetchTextVerified({ op: "getTimetable", params: {} });
			parseTimetableHtml(res.bodyText);
			await this.appendAuditLog({ client, tool: "utol_status", status: "ok" });
			return {
				fetcher: fetcherStatus,
				authenticated: true,
				remoteEnabled: false,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_status",
				status: "error",
				errorCode: safe.code,
			});
			return {
				fetcher: fetcherStatus,
				authenticated: false,
				remoteEnabled: false,
				authNote: safe.message,
			};
		}
	}

	async listCourses(
		params: { year?: string; term?: string; all?: boolean; forceRefresh?: boolean } = {},
		client = "local",
	): Promise<ListCoursesResult> {
		const cacheKey = `timetable:${params.year ?? ""}:${params.term ?? ""}`;
		try {
			let parsed = this.getCached<ReturnType<typeof parseTimetableHtml>>(
				cacheKey,
				params.forceRefresh,
			);
			if (!parsed) {
				const res = await this.fetchTextVerified({
					op: "getTimetable",
					params: {
						...(params.year ? { risyunen: params.year } : {}),
						...(params.term ? { kikanCd: params.term } : {}),
					},
				});
				parsed = this.setCached(cacheKey, parseTimetableHtml(res.bodyText), TTL_LONG_MS);
			}

			let courses = parsed.courses.map((c) => ({ ...c }));
			const warnings = [...parsed.warnings];

			if (params.all) {
				const tasksData = await this.fetchParsedTasks(params.forceRefresh);
				const seen = new Set(courses.map((c) => c.courseId));
				for (const opt of tasksData.courseOptions) {
					if (!seen.has(opt.courseId)) {
						seen.add(opt.courseId);
						courses.push({
							courseId: opt.courseId,
							title: opt.title,
							instructors: [],
							schedules: [],
							isIntensive: false,
							notices: [],
						});
					}
				}
			}

			const memos = await this.safeGetCourseMemos(courses.map((c) => c.courseId));
			courses = courses.map((c) => ({
				...c,
				...(memos[c.courseId]?.trim() ? { memo: memos[c.courseId]?.trim() } : {}),
			}));

			await this.appendAuditLog({ client, tool: "utol_list_courses", status: "ok" });
			return {
				...(parsed.year ? { year: parsed.year } : {}),
				...(parsed.termCode ? { termCode: parsed.termCode } : {}),
				courses,
				...(parsed.importantNoticeMarkdown
					? { importantNoticeMarkdown: truncateMarkdown(parsed.importantNoticeMarkdown).text }
					: {}),
				warnings,
				untrustedExternalContent: true,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_list_courses",
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}

	private async fetchParsedTasks(forceRefresh?: boolean) {
		const cacheKey = "tasks:initial";
		const cached = this.getCached<ReturnType<typeof parseTasksHtml>>(cacheKey, forceRefresh);
		if (cached) return cached;
		const res = await this.fetchTextVerified({ op: "getTasks", params: {} });
		return this.setCached(cacheKey, parseTasksHtml(res.bodyText), TTL_LONG_MS);
	}

	async listTasks(
		params: {
			dueWithinDays?: number;
			type?: UtolTaskKind | "all";
			unsubmittedOnly?: boolean;
			forceRefresh?: boolean;
		} = {},
		client = "local",
	): Promise<ListTasksResult> {
		try {
			const parsed = await this.fetchParsedTasks(params.forceRefresh);
			let filtered = [...parsed.tasks];

			if (params.type && params.type !== "all") {
				filtered = filtered.filter((t) => t.kind === params.type);
			}
			if (params.unsubmittedOnly) {
				filtered = filtered.filter((t) => !t.submitted && !t.noSubmissionFlag);
			}
			if (params.dueWithinDays !== undefined && params.dueWithinDays > 0) {
				const now = Date.now();
				const limit = now + params.dueWithinDays * 24 * 60 * 60 * 1000;
				filtered = filtered.filter((t) => {
					const ts = parseUtolJstDate(t.deadlineAt);
					return ts !== undefined && ts >= now && ts <= limit;
				});
			}

			filtered.sort((a, b) => {
				const ta = parseUtolJstDate(a.deadlineAt) ?? Number.MAX_SAFE_INTEGER;
				const tb = parseUtolJstDate(b.deadlineAt) ?? Number.MAX_SAFE_INTEGER;
				return ta - tb;
			});

			await this.appendAuditLog({ client, tool: "utol_list_tasks", status: "ok" });
			return {
				tasks: filtered,
				totalUnfiltered: parsed.tasks.length,
				...(parsed.filterWarning ? { filterWarning: parsed.filterWarning } : {}),
				untrustedExternalContent: true,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_list_tasks",
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}

	async getCourse(
		params: { courseId: string; forceRefresh?: boolean },
		client = "local",
	): Promise<CourseDetailParseResult & { untrustedExternalContent: true }> {
		const cacheKey = `course:${params.courseId}`;
		try {
			let parsed = this.getCached<CourseDetailParseResult>(cacheKey, params.forceRefresh);
			if (!parsed) {
				const res = await this.fetchTextVerified({
					op: "getCourse",
					params: { idnumber: params.courseId },
				});
				parsed = this.setCached(
					cacheKey,
					parseCourseHtml(res.bodyText, params.courseId),
					TTL_SHORT_MS,
				);
			}
			const memos = await this.safeGetCourseMemos([params.courseId]);
			const memo = memos[params.courseId]?.trim();
			const result: CourseDetailParseResult & { untrustedExternalContent: true } = {
				...parsed,
				...(memo ? { memo } : {}),
				materials: parsed.materials.map((m) => ({
					...m,
					descriptionMarkdown: truncateMarkdown(m.descriptionMarkdown).text,
				})),
				untrustedExternalContent: true,
			};
			await this.appendAuditLog({
				client,
				tool: "utol_get_course",
				courseId: params.courseId,
				status: "ok",
			});
			return result;
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_get_course",
				courseId: params.courseId,
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}

	async getAnnouncement(
		params: { courseId: string; informationId: string; forceRefresh?: boolean },
		client = "local",
	): Promise<AnnouncementDetailParseResult & { untrustedExternalContent: true }> {
		const cacheKey = `announcement:${params.courseId}:${params.informationId}`;
		try {
			let parsed = this.getCached<AnnouncementDetailParseResult>(cacheKey, params.forceRefresh);
			if (!parsed) {
				const res = await this.fetchTextVerified({
					op: "getAnnouncement",
					params: {
						idnumber: params.courseId,
						informationId: params.informationId,
					},
				});
				parsed = this.setCached(
					cacheKey,
					parseAnnouncementFragmentHtml(res.bodyText, params.courseId, params.informationId),
					TTL_SHORT_MS,
				);
			}
			await this.appendAuditLog({
				client,
				tool: "utol_get_announcement",
				courseId: params.courseId,
				contentId: params.informationId,
				status: "ok",
			});
			return {
				...parsed,
				bodyMarkdown: truncateMarkdown(parsed.bodyMarkdown).text,
				untrustedExternalContent: true,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_get_announcement",
				courseId: params.courseId,
				contentId: params.informationId,
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}

	async getReport(
		params: { courseId: string; reportId: string; forceRefresh?: boolean },
		client = "local",
	): Promise<
		ReportDetailParseResult & {
			statusText?: string;
			untrustedExternalContent: true;
		}
	> {
		const cacheKey = `report:${params.courseId}:${params.reportId}`;
		try {
			let parsed = this.getCached<ReportDetailParseResult>(cacheKey, params.forceRefresh);
			if (!parsed) {
				const res = await this.fetchTextVerified({
					op: "getReport",
					params: {
						idnumber: params.courseId,
						reportId: params.reportId,
					},
				});
				parsed = this.setCached(
					cacheKey,
					parseReportHtml(res.bodyText, params.courseId, params.reportId),
					TTL_SHORT_MS,
				);
			}

			// Look up submission status from cached course/task data (or fetch course page)
			let statusText: string | undefined;
			const cachedCourse = this.getCached<CourseDetailParseResult>(`course:${params.courseId}`);
			if (cachedCourse) {
				statusText = cachedCourse.reports.find((r) => r.reportId === params.reportId)?.statusText;
			} else {
				const cachedTasks = this.getCached<ReturnType<typeof parseTasksHtml>>("tasks:initial");
				statusText = cachedTasks?.tasks.find(
					(t) =>
						t.kind === "report" &&
						t.courseId === params.courseId &&
						t.contentId === params.reportId,
				)?.statusText;
			}

			await this.appendAuditLog({
				client,
				tool: "utol_get_report",
				courseId: params.courseId,
				contentId: params.reportId,
				status: "ok",
			});
			return {
				...parsed,
				bodyMarkdown: truncateMarkdown(parsed.bodyMarkdown).text,
				...(statusText ? { statusText } : {}),
				untrustedExternalContent: true,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_get_report",
				courseId: params.courseId,
				contentId: params.reportId,
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}

	async getMaterial(
		params: { courseId: string; materialId: string; forceRefresh?: boolean },
		client = "local",
	): Promise<CourseMaterialItem & { courseId: string; untrustedExternalContent: true }> {
		try {
			const course = await this.getCourse(
				{ courseId: params.courseId, forceRefresh: params.forceRefresh },
				client,
			);
			const mat = course.materials.find((m) => m.materialId === params.materialId);
			if (!mat) {
				throw new UtolError("NOT_FOUND", `Material ${params.materialId} not found in course`);
			}
			await this.appendAuditLog({
				client,
				tool: "utol_get_material",
				courseId: params.courseId,
				contentId: params.materialId,
				status: "ok",
			});
			return {
				courseId: params.courseId,
				...mat,
				untrustedExternalContent: true,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_get_material",
				courseId: params.courseId,
				contentId: params.materialId,
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}

	async getTest(
		params: { courseId: string; examinationId: string; forceRefresh?: boolean },
		client = "local",
	): Promise<{
		summary: CourseTestSummary;
		result: TestResultParseResult | null;
		note?: string;
		untrustedExternalContent: true;
	}> {
		try {
			const course = await this.getCourse(
				{ courseId: params.courseId, forceRefresh: params.forceRefresh },
				client,
			);
			const summary = course.tests.find((t) => t.examinationId === params.examinationId);
			if (!summary) {
				throw new UtolError("NOT_FOUND", `Test ${params.examinationId} not found in course`);
			}

			// Strictly link-driven: only fetch takeresult if the course HTML explicitly exposed a takeresult link
			if (!summary.resultViewable) {
				await this.appendAuditLog({
					client,
					tool: "utol_get_test",
					courseId: params.courseId,
					contentId: params.examinationId,
					status: "ok",
				});
				return {
					summary,
					result: null,
					note: "受験済み結果リンク (takeresult) がコース画面に存在しないため、安全ガードにより概要のみ返却します（taketop にはアクセスしません）。",
					untrustedExternalContent: true,
				};
			}

			const cacheKey = `testResult:${params.courseId}:${params.examinationId}`;
			let parsedResult = this.getCached<TestResultParseResult>(cacheKey, params.forceRefresh);
			if (!parsedResult) {
				const res = await this.fetchTextVerified({
					op: "getTestResult",
					params: {
						idnumber: params.courseId,
						examinationId: params.examinationId,
					},
				});
				parsedResult = this.setCached(
					cacheKey,
					parseTestResultHtml(res.bodyText, params.courseId, params.examinationId),
					TTL_SHORT_MS,
				);
			}

			await this.appendAuditLog({
				client,
				tool: "utol_get_test",
				courseId: params.courseId,
				contentId: params.examinationId,
				status: "ok",
			});
			return {
				summary,
				result: parsedResult,
				untrustedExternalContent: true,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_get_test",
				courseId: params.courseId,
				contentId: params.examinationId,
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}

	private async resolveTempFileId(params: {
		fileName: string;
		objectName: string;
		id: string;
		idnumber: string;
		forceRefresh?: boolean;
	}): Promise<string> {
		if (!params.forceRefresh) {
			const cached = this.tempFileCache.get(params.objectName);
			if (cached && Date.now() < cached.expiresAt) {
				return cached.fileId;
			}
		}

		const inflight = this.tempFileInflight.get(params.objectName);
		if (inflight) return inflight;

		const promise = this.fetchTextVerified({
			op: "makeTempFile",
			params: {
				fileName: params.fileName,
				objectName: params.objectName,
				id: params.id,
				idnumber: params.idnumber,
			},
		})
			.then((res) => {
				const fileId = res.bodyText.trim();
				if (!TEMP_FILE_ID_RE.test(fileId)) {
					throw new UtolError(
						"UPSTREAM_ERROR",
						"UTOL make/tempfile did not return a valid 20-character temporary file ID",
					);
				}
				this.tempFileCache.set(params.objectName, {
					fileId,
					expiresAt: Date.now() + 60_000,
				});
				return fileId;
			})
			.finally(() => {
				this.tempFileInflight.delete(params.objectName);
			});

		this.tempFileInflight.set(params.objectName, promise);
		return promise;
	}

	async getAttachment(
		params: {
			attachmentRef: string;
			pageStart?: number;
			pageEnd?: number;
			maxChars?: number;
			forceRefresh?: boolean;
		},
		client = "local",
	): Promise<AttachmentToolResult> {
		const parsedRef = parseAttachmentRef(params.attachmentRef);
		const refHash = crypto.createHash("sha256").update(params.attachmentRef).digest("hex").slice(0, 16);

		try {
			let fileName = "";
			let objectName = "";
			let virusScanUnavailable = false;
			let materialResource: {
				resourceId: string;
				contentId: string;
				endDate: string;
			} | null = null;

			if (parsedRef.kind === "material") {
				const course = await this.getCourse(
					{ courseId: parsedRef.courseId, forceRefresh: params.forceRefresh },
					client,
				);
				const mat = course.materials.find((m) => m.materialId === parsedRef.materialId);
				const resItem = mat?.resources.find(
					(r): r is Extract<typeof r, { kind: "utol_file" }> =>
						r.kind === "utol_file" && r.resourceId === parsedRef.resourceId,
				);
				if (!resItem || extractUuidFromObjectName(resItem.objectName) !== parsedRef.objectUuid) {
					throw new UtolError("NOT_FOUND", "Material attachment not found or UUID mismatch");
				}
				fileName = resItem.fileName;
				objectName = resItem.objectName;
				virusScanUnavailable = resItem.virusScanUnavailable;
				materialResource = {
					resourceId: resItem.resourceId,
					contentId: resItem.contentId,
					endDate: resItem.endDate,
				};
			} else {
				const report = await this.getReport(
					{
						courseId: parsedRef.courseId,
						reportId: parsedRef.reportId,
						forceRefresh: params.forceRefresh,
					},
					client,
				);
				const att = report.attachments.find(
					(a) => extractUuidFromObjectName(a.objectName) === parsedRef.objectUuid,
				);
				if (!att) {
					throw new UtolError("NOT_FOUND", "Report attachment not found or UUID mismatch");
				}
				fileName = att.fileName;
				objectName = att.objectName;
				virusScanUnavailable = att.virusScanUnavailable;
			}

			const cachePath = computeAttachmentCachePath(
				this.cacheRootDir,
				parsedRef.courseId,
				objectName,
				fileName,
			);

			let bytes: Uint8Array | undefined;
			let cached = false;
			const warnings: string[] = [];

			if (!params.forceRefresh) {
				try {
					const diskBuf = await fs.readFile(cachePath);
					bytes = new Uint8Array(diskBuf);
					cached = true;
				} catch {
					// cache miss
				}
			}

			if (!bytes) {
				const binRes =
					parsedRef.kind === "material" && materialResource
						? await (async () => {
								const fileId = await this.resolveTempFileId({
									fileName,
									objectName,
									id: materialResource.resourceId,
									idnumber: parsedRef.courseId,
									forceRefresh: params.forceRefresh,
								});
								return this.fetchBinaryVerified({
									op: "downloadMaterialFile",
									params: {
										fileName,
										fileId,
										idnumber: parsedRef.courseId,
										resourceId: materialResource.resourceId,
										contentId: materialResource.contentId,
										endDate: materialResource.endDate,
									},
								});
							})()
						: await this.fetchBinaryVerified({
								op: "downloadReportAttachment",
								params: {
									reportId: parsedRef.kind === "report" ? parsedRef.reportId : "",
									idnumber: parsedRef.courseId,
									downloadFileName: fileName,
									objectName,
								},
							});

				if (binRes.data.byteLength > MAX_ATTACHMENT_BYTES) {
					throw new UtolError("FILE_TOO_LARGE", "Attachment exceeds 100MB limit");
				}

				if (!hasAttachmentDisposition(binRes.contentDisposition)) {
					throw new UtolError(
						"UPSTREAM_ERROR",
						"Download response did not include Content-Disposition: attachment",
					);
				}

				const headerName = decodeContentDispositionFilename(binRes.contentDisposition);
				if (headerName && headerName !== fileName) {
					warnings.push("Content-Disposition filename differed from page filename; kept page filename");
				}

				bytes = binRes.data;
				await writeAttachmentCacheAtomic(cachePath, bytes);
			}

			if (bytes.byteLength === 0) {
				warnings.push("Downloaded attachment is 0 bytes");
			}

			const mimeType = detectMimeFromMagicBytes(bytes, fileName);
			let textContent: string | undefined;
			let pdfMeta: AttachmentToolResult["pdfMeta"];
			let imageBase64: string | undefined;

			if (mimeType === "application/pdf" && bytes.byteLength > 0) {
				const pdf = await extractPdfPages(bytes, {
					pageStart: params.pageStart,
					pageEnd: params.pageEnd,
					maxChars: params.maxChars,
				});
				textContent = pdf.text;
				pdfMeta = {
					totalPages: pdf.totalPages,
					pageStart: pdf.pageStart,
					pageEnd: pdf.pageEnd,
					truncated: pdf.truncated,
					...(pdf.nextPageStart ? { nextPageStart: pdf.nextPageStart } : {}),
					likelyScannedPdf: pdf.likelyScannedPdf,
				};
				if (pdf.likelyScannedPdf) {
					warnings.push(
						"Very little extractable text found; this PDF may be scanned/image-based.",
					);
				}
			} else if (mimeType.startsWith("image/")) {
				if (bytes.byteLength <= MAX_MCP_IMAGE_BYTES) {
					imageBase64 = Buffer.from(bytes).toString("base64");
				} else {
					warnings.push("Image exceeds 5MB inline MCP limit; use localPath to inspect.");
				}
			} else if (
				mimeType.includes("wordprocessingml") ||
				mimeType.includes("presentationml")
			) {
				const office = extractOfficeXmlText(bytes, mimeType, params.maxChars);
				if (office) {
					textContent = office.text;
					if (office.truncated) {
						warnings.push("Office document text was truncated.");
					}
				}
			} else if (
				mimeType === "text/plain" ||
				mimeType === "text/csv" ||
				mimeType === "application/json" ||
				mimeType === "text/markdown"
			) {
				const decoded = new TextDecoder("utf-8").decode(bytes);
				const limit = params.maxChars ?? DEFAULT_TEXT_CHUNK_CHARS;
				if (decoded.length > limit) {
					textContent = decoded.slice(0, limit);
					warnings.push(`Text file truncated at ${limit} characters.`);
				} else {
					textContent = decoded;
				}
			}

			await this.appendAuditLog({
				client,
				tool: "utol_get_attachment",
				courseId: parsedRef.courseId,
				attachmentHash: refHash,
				status: "ok",
			});

			return {
				attachmentRef: params.attachmentRef,
				courseId: parsedRef.courseId,
				fileName,
				localPath: cachePath,
				sizeBytes: bytes.byteLength,
				mimeType,
				cached,
				virusScanUnavailable,
				warnings,
				...(textContent !== undefined ? { textContent } : {}),
				...(pdfMeta ? { pdfMeta } : {}),
				...(imageBase64 ? { imageBase64 } : {}),
				untrustedExternalContent: true,
			};
		} catch (err) {
			const safe = toSafeErrorPayload(err);
			await this.appendAuditLog({
				client,
				tool: "utol_get_attachment",
				courseId: parsedRef.courseId,
				attachmentHash: refHash,
				status: "error",
				errorCode: safe.code,
			});
			throw err;
		}
	}
}
