import { UtolError } from "./errors.js";
import {
	BridgeOperationSchema,
	COURSE_ID_RE,
	END_DATE_RE,
	KIKAN_CD_RE,
	NONEMPTY_QUERY_TEXT_RE,
	NUMERIC_ID_RE,
	OBJECT_NAME_RE,
	TEMP_FILE_ID_RE,
	UTOL_ORIGIN,
	YEAR_RE,
	type BuiltOperationRequest,
	type UtolHttpOperation,
} from "./operations.js";

const UNSAFE_DECODED_SEGMENT_CHARS_RE = /[/\\?#%;\x00-\x1f\x7f]/;
const FORBIDDEN_RAW_ENCODED_IN_SEG_RE = /%(?:2[35ef]|3[bf]|5c|0[0-9a-f]|1[0-9a-f]|7f)/i;

/**
 * Validates that an unencoded single path segment contains no traversal or delimiter tricks.
 */
export function assertSafeSinglePathSegment(segment: string): string {
	if (!segment || segment.length > 255) {
		throw new UtolError("FORBIDDEN_ACTION", "Path segment length is invalid");
	}
	if (segment === "." || segment === ".." || UNSAFE_DECODED_SEGMENT_CHARS_RE.test(segment)) {
		throw new UtolError("FORBIDDEN_ACTION", "Unsafe characters in path segment");
	}
	let decoded: string;
	try {
		decoded = decodeURIComponent(segment);
	} catch (err) {
		throw new UtolError("FORBIDDEN_ACTION", "Invalid percent-encoding in path segment", {
			cause: err,
		});
	}
	if (decoded === "." || decoded === ".." || UNSAFE_DECODED_SEGMENT_CHARS_RE.test(decoded)) {
		throw new UtolError("FORBIDDEN_ACTION", "Unsafe characters in decoded path segment");
	}
	return segment;
}

/**
 * Produces a safe, single-segment filename for UTOL download URLs.
 * Never reproduces UTOL's raw encodeURI path logic because /, ?, #, ;, .. are unsafe in paths.
 */
export function makeSafeDownloadSegment(rawFileName: string): string {
	if (typeof rawFileName !== "string") {
		throw new UtolError("FORBIDDEN_ACTION", "Filename must be a string");
	}
	if (/[\x00-\x1f\x7f]/.test(rawFileName)) {
		throw new UtolError("FORBIDDEN_ACTION", "Control characters in filename");
	}

	let candidate = rawFileName;
	try {
		const decoded = decodeURIComponent(rawFileName);
		if (/[\x00-\x1f\x7f]/.test(decoded)) {
			throw new UtolError("FORBIDDEN_ACTION", "Control characters in decoded filename");
		}
	} catch (err) {
		if (err instanceof UtolError) throw err;
		// Raw filename containing literal '%' (e.g. "100%.pdf") is valid input; '%' is sanitized below.
	}

	candidate = candidate
		.replace(/[\s\u3000/\\?#%;\x00-\x1f\x7f]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");

	if (!candidate || /^\.+$/.test(candidate)) {
		candidate = "file";
	}
	if (candidate.length > 180) {
		candidate = candidate.slice(0, 180);
		if (/^\.+$/.test(candidate)) candidate = "file";
	}

	assertSafeSinglePathSegment(candidate);
	const encoded = encodeURIComponent(candidate);
	if (FORBIDDEN_RAW_ENCODED_IN_SEG_RE.test(encoded)) {
		throw new UtolError("FORBIDDEN_ACTION", "Encoded segment contains forbidden sequence");
	}
	return encoded;
}

interface QueryRule {
	required: boolean;
	pattern: RegExp;
}

interface PathAllowRule {
	exactPath?: string;
	prefixWithOneSegment?: string;
	queries: Record<string, QueryRule>;
}

const ALLOWED_GET_RULES: readonly PathAllowRule[] = [
	{
		exactPath: "/lms/timetable",
		queries: {
			risyunen: { required: false, pattern: YEAR_RE },
			kikanCd: { required: false, pattern: KIKAN_CD_RE },
		},
	},
	{
		exactPath: "/lms/task",
		queries: {},
	},
	{
		exactPath: "/lms/course",
		queries: {
			idnumber: { required: true, pattern: COURSE_ID_RE },
		},
	},
	{
		exactPath: "/lms/coursetop/information/listdetail",
		queries: {
			idnumber: { required: true, pattern: COURSE_ID_RE },
			informationId: { required: true, pattern: NUMERIC_ID_RE },
		},
	},
	{
		exactPath: "/lms/course/report/submission",
		queries: {
			idnumber: { required: true, pattern: COURSE_ID_RE },
			reportId: { required: true, pattern: NUMERIC_ID_RE },
		},
	},
	{
		prefixWithOneSegment: "/lms/course/report/submission_download/",
		queries: {
			reportId: { required: true, pattern: NUMERIC_ID_RE },
			idnumber: { required: true, pattern: COURSE_ID_RE },
			downloadFileName: { required: true, pattern: NONEMPTY_QUERY_TEXT_RE },
			objectName: { required: true, pattern: OBJECT_NAME_RE },
			downloadMode: { required: true, pattern: /^$/ },
		},
	},
	{
		exactPath: "/lms/course/make/tempfile",
		queries: {
			fileName: { required: true, pattern: NONEMPTY_QUERY_TEXT_RE },
			objectName: { required: true, pattern: OBJECT_NAME_RE },
			id: { required: true, pattern: NUMERIC_ID_RE },
			idnumber: { required: true, pattern: COURSE_ID_RE },
		},
	},
	{
		prefixWithOneSegment: "/lms/course/material/setfiledown/",
		queries: {
			fileName: { required: true, pattern: NONEMPTY_QUERY_TEXT_RE },
			fileId: { required: true, pattern: TEMP_FILE_ID_RE },
			idnumber: { required: true, pattern: COURSE_ID_RE },
			resourceId: { required: true, pattern: NUMERIC_ID_RE },
			screen: { required: true, pattern: /^1$/ },
			contentId: { required: true, pattern: NUMERIC_ID_RE },
			endDate: { required: true, pattern: END_DATE_RE },
		},
	},
	{
		exactPath: "/lms/course/examination/takeresult",
		queries: {
			idnumber: { required: true, pattern: COURSE_ID_RE },
			examinationId: { required: true, pattern: NUMERIC_ID_RE },
		},
	},
];

function assertNoRawPathTraversal(rawUrl: string): void {
	if (/[\x00-\x1f\x7f\\]/.test(rawUrl)) {
		throw new UtolError("FORBIDDEN_ACTION", "Control characters or backslash in URL");
	}
	const afterOrigin = rawUrl.startsWith(UTOL_ORIGIN) ? rawUrl.slice(UTOL_ORIGIN.length) : rawUrl;
	const rawPath = afterOrigin.split(/[?#]/, 1)[0] ?? "";
	if (rawPath.includes(";") || rawPath.includes("//")) {
		throw new UtolError("FORBIDDEN_ACTION", "Forbidden path delimiter in raw URL");
	}
	if (rawPath.length > 1 && rawPath.endsWith("/")) {
		throw new UtolError("FORBIDDEN_ACTION", "Trailing slash is not allowed");
	}
	const rawSegments = rawPath.split("/");
	for (const seg of rawSegments) {
		if (seg === "." || seg === "..") {
			throw new UtolError("FORBIDDEN_ACTION", "Dot segment in raw URL is forbidden");
		}
		if (FORBIDDEN_RAW_ENCODED_IN_SEG_RE.test(seg)) {
			throw new UtolError("FORBIDDEN_ACTION", "Forbidden percent-encoding in raw URL segment");
		}
	}
}

function validateDownloadSegment(encodedSeg: string): void {
	if (!encodedSeg || encodedSeg.includes("/")) {
		throw new UtolError("FORBIDDEN_ACTION", "Invalid single-segment download name");
	}
	if (FORBIDDEN_RAW_ENCODED_IN_SEG_RE.test(encodedSeg)) {
		throw new UtolError("FORBIDDEN_ACTION", "Forbidden percent-encoding in download segment");
	}
	let decoded: string;
	try {
		decoded = decodeURIComponent(encodedSeg);
	} catch (err) {
		throw new UtolError("FORBIDDEN_ACTION", "Malformed percent-encoding in download segment", {
			cause: err,
		});
	}
	assertSafeSinglePathSegment(decoded);
}

/**
 * Stage 2 post-normalization allowlist guard.
 */
export function assertAllowlistedUtolGetUrl(rawUrl: string, method = "GET"): URL {
	if (method.toUpperCase() !== "GET") {
		throw new UtolError("FORBIDDEN_ACTION", `HTTP method ${method} is blocked by Read-Only policy`);
	}
	assertNoRawPathTraversal(rawUrl);

	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch (err) {
		throw new UtolError("FORBIDDEN_ACTION", "Malformed URL", { cause: err });
	}

	if (
		parsed.protocol !== "https:" ||
		parsed.origin !== UTOL_ORIGIN ||
		parsed.port !== "" ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.hash !== ""
	) {
		throw new UtolError("FORBIDDEN_ACTION", "URL origin or credentials violate Read-Only policy");
	}

	const path = parsed.pathname;
	if (path.includes(";") || path.includes("//") || (path.length > 1 && path.endsWith("/"))) {
		throw new UtolError("FORBIDDEN_ACTION", "Normalized path violates Read-Only policy");
	}

	let matchedRule: PathAllowRule | undefined;
	for (const rule of ALLOWED_GET_RULES) {
		if (rule.exactPath !== undefined && path === rule.exactPath) {
			if (path.includes("%")) {
				throw new UtolError("FORBIDDEN_ACTION", "Percent-encoding is forbidden on static path");
			}
			matchedRule = rule;
			break;
		}
		if (rule.prefixWithOneSegment !== undefined && path.startsWith(rule.prefixWithOneSegment)) {
			const tail = path.slice(rule.prefixWithOneSegment.length);
			if (!tail || tail.includes("/")) {
				continue;
			}
			validateDownloadSegment(tail);
			matchedRule = rule;
			break;
		}
	}

	if (!matchedRule) {
		throw new UtolError("FORBIDDEN_ACTION", `Path ${path} is not in the Read-Only allowlist`);
	}

	const seenKeys = new Set<string>();
	for (const [key, value] of parsed.searchParams.entries()) {
		if (seenKeys.has(key)) {
			throw new UtolError("FORBIDDEN_ACTION", `Duplicate query parameter: ${key}`);
		}
		seenKeys.add(key);
		const qRule = matchedRule.queries[key];
		if (!qRule) {
			throw new UtolError("FORBIDDEN_ACTION", `Unknown query parameter: ${key}`);
		}
		if (!qRule.pattern.test(value)) {
			throw new UtolError("FORBIDDEN_ACTION", `Invalid value for query parameter: ${key}`);
		}
	}

	for (const [key, qRule] of Object.entries(matchedRule.queries)) {
		if (qRule.required && !seenKeys.has(key)) {
			throw new UtolError("FORBIDDEN_ACTION", `Missing required query parameter: ${key}`);
		}
	}

	return parsed;
}

/**
 * Stage 1 + Stage 2: Validates a named operation and builds a strictly allowlisted GET request.
 */
export function buildAllowlistedOperationUrl(input: UtolHttpOperation): BuiltOperationRequest {
	const parsedOp = BridgeOperationSchema.safeParse(input);
	if (!parsedOp.success || parsedOp.data.op === "getCourseMemos") {
		throw new UtolError("FORBIDDEN_ACTION", "Invalid or non-HTTP operation");
	}
	const opData = parsedOp.data;

	let path: string;
	const search = new URLSearchParams();
	let redirect: "manual" | "follow" = "manual";
	let binary = false;

	switch (opData.op) {
		case "getTimetable": {
			path = "/lms/timetable";
			if (opData.params.risyunen) search.set("risyunen", opData.params.risyunen);
			if (opData.params.kikanCd !== undefined && opData.params.kikanCd !== "") {
				search.set("kikanCd", opData.params.kikanCd);
			}
			break;
		}
		case "probeAuthTimetable": {
			path = "/lms/timetable";
			redirect = "follow";
			break;
		}
		case "getTasks": {
			path = "/lms/task";
			break;
		}
		case "getCourse": {
			path = "/lms/course";
			search.set("idnumber", opData.params.idnumber);
			break;
		}
		case "getAnnouncement": {
			path = "/lms/coursetop/information/listdetail";
			search.set("idnumber", opData.params.idnumber);
			search.set("informationId", opData.params.informationId);
			break;
		}
		case "getReport": {
			path = "/lms/course/report/submission";
			search.set("idnumber", opData.params.idnumber);
			search.set("reportId", opData.params.reportId);
			break;
		}
		case "getTestResult": {
			path = "/lms/course/examination/takeresult";
			search.set("idnumber", opData.params.idnumber);
			search.set("examinationId", opData.params.examinationId);
			break;
		}
		case "makeTempFile": {
			path = "/lms/course/make/tempfile";
			search.set("fileName", opData.params.fileName);
			search.set("objectName", opData.params.objectName);
			search.set("id", opData.params.id);
			search.set("idnumber", opData.params.idnumber);
			break;
		}
		case "downloadMaterialFile": {
			const seg = makeSafeDownloadSegment(opData.params.fileName);
			path = `/lms/course/material/setfiledown/${seg}`;
			search.set("fileName", opData.params.fileName);
			search.set("fileId", opData.params.fileId);
			search.set("idnumber", opData.params.idnumber);
			search.set("resourceId", opData.params.resourceId);
			search.set("screen", "1");
			search.set("contentId", opData.params.contentId);
			search.set("endDate", opData.params.endDate);
			binary = true;
			break;
		}
		case "downloadReportAttachment": {
			const seg = makeSafeDownloadSegment(opData.params.downloadFileName);
			path = `/lms/course/report/submission_download/${seg}`;
			search.set("reportId", opData.params.reportId);
			search.set("idnumber", opData.params.idnumber);
			search.set("downloadFileName", opData.params.downloadFileName);
			search.set("objectName", opData.params.objectName);
			search.set("downloadMode", "");
			binary = true;
			break;
		}
	}

	const url = new URL(path, UTOL_ORIGIN);
	url.search = search.toString();
	const verified = assertAllowlistedUtolGetUrl(url.toString(), "GET");

	return {
		op: opData.op,
		method: "GET",
		url: verified.toString(),
		redirect,
		binary,
	};
}
