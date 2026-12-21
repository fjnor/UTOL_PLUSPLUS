export const UTOL_ORIGIN = "https://utol.ecc.u-tokyo.ac.jp";

export const COURSE_ID_RE = /^\d{4}_[0-9A-Z]+_[0-9A-Za-z-]+_\d{2}$/;
export const NUMERIC_ID_RE = /^\d{1,10}$/;
export const YEAR_RE = /^\d{4}$/;
export const KIKAN_CD_RE = /^(0[A-E])?$/;
export const OBJECT_NAME_RE =
	/^\d{4}\/\d{2}\/\d{2}\/\d{2}\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const TEMP_FILE_ID_RE = /^[0-9A-Za-z]{20}$/;
export const NONEMPTY_QUERY_TEXT_RE = /^[^\x00-\x1f\x7f]{1,512}$/;
export const END_DATE_RE = /^[^\x00-\x1f\x7f]{0,64}$/;
export const NONCE_HEX_RE = /^[0-9a-f]{64}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UNSAFE_DECODED_SEG_RE = /[/\\?#%;\x00-\x1f\x7f]/;
const FORBIDDEN_RAW_ENCODED_IN_SEG_RE = /%(?:2[35ef]|3[bf]|5c|0[0-9a-f]|1[0-9a-f]|7f)/i;

const ALLOWED_GET_RULES = [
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

export class BridgeGuardError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "BridgeGuardError";
		this.code = code;
	}
}

export function assertSafeSinglePathSegment(seg) {
	if (!seg || seg.length > 255) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Path segment length is invalid");
	}
	if (seg === "." || seg === ".." || UNSAFE_DECODED_SEG_RE.test(seg)) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Unsafe characters in path segment");
	}
	let decoded;
	try {
		decoded = decodeURIComponent(seg);
	} catch {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Invalid percent-encoding in path segment");
	}
	if (decoded === "." || decoded === ".." || UNSAFE_DECODED_SEG_RE.test(decoded)) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Unsafe characters in decoded path segment");
	}
	return seg;
}

export function makeSafeDownloadSegment(rawFileName) {
	if (typeof rawFileName !== "string" || /[\x00-\x1f\x7f]/.test(rawFileName)) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Invalid filename");
	}
	try {
		const decoded = decodeURIComponent(rawFileName);
		if (/[\x00-\x1f\x7f]/.test(decoded)) {
			throw new BridgeGuardError("FORBIDDEN_ACTION", "Control characters in filename");
		}
	} catch (err) {
		if (err instanceof BridgeGuardError) throw err;
	}

	let candidate = rawFileName
		.replace(/[\s\u3000/\\?#%;\x00-\x1f\x7f]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");

	if (!candidate || /^\.+$/.test(candidate)) candidate = "file";
	if (candidate.length > 180) {
		candidate = candidate.slice(0, 180);
		if (/^\.+$/.test(candidate)) candidate = "file";
	}
	assertSafeSinglePathSegment(candidate);
	const encoded = encodeURIComponent(candidate);
	if (FORBIDDEN_RAW_ENCODED_IN_SEG_RE.test(encoded)) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Forbidden encoded sequence");
	}
	return encoded;
}

export function assertAllowlistedUtolGetUrl(rawUrl, method = "GET") {
	if (String(method).toUpperCase() !== "GET") {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Only GET is allowed");
	}
	if (/[\x00-\x1f\x7f\\]/.test(rawUrl)) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Invalid characters in URL");
	}
	const afterOrigin = rawUrl.startsWith(UTOL_ORIGIN) ? rawUrl.slice(UTOL_ORIGIN.length) : rawUrl;
	const rawPath = afterOrigin.split(/[?#]/, 1)[0] ?? "";
	if (rawPath.includes(";") || rawPath.includes("//") || (rawPath.length > 1 && rawPath.endsWith("/"))) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Forbidden path format");
	}
	for (const seg of rawPath.split("/")) {
		if (seg === "." || seg === ".." || FORBIDDEN_RAW_ENCODED_IN_SEG_RE.test(seg)) {
			throw new BridgeGuardError("FORBIDDEN_ACTION", "Dot segment or forbidden encoding in URL");
		}
	}

	let parsed;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Malformed URL");
	}
	if (
		parsed.protocol !== "https:" ||
		parsed.origin !== UTOL_ORIGIN ||
		parsed.port !== "" ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.hash !== ""
	) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Forbidden origin");
	}

	const path = parsed.pathname;
	if (path.includes(";") || path.includes("//") || (path.length > 1 && path.endsWith("/"))) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Forbidden normalized path");
	}

	let matchedRule = null;
	for (const rule of ALLOWED_GET_RULES) {
		if (rule.exactPath !== undefined && path === rule.exactPath) {
			if (path.includes("%")) {
				throw new BridgeGuardError("FORBIDDEN_ACTION", "Unexpected encoding on static path");
			}
			matchedRule = rule;
			break;
		}
		if (rule.prefixWithOneSegment !== undefined && path.startsWith(rule.prefixWithOneSegment)) {
			const tail = path.slice(rule.prefixWithOneSegment.length);
			if (!tail || tail.includes("/")) continue;
			if (FORBIDDEN_RAW_ENCODED_IN_SEG_RE.test(tail)) {
				throw new BridgeGuardError("FORBIDDEN_ACTION", "Forbidden encoded sequence in segment");
			}
			let decodedTail;
			try {
				decodedTail = decodeURIComponent(tail);
			} catch {
				throw new BridgeGuardError("FORBIDDEN_ACTION", "Malformed percent-encoding in download segment");
			}
			assertSafeSinglePathSegment(decodedTail);
			matchedRule = rule;
			break;
		}
	}
	if (!matchedRule) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", `Path ${path} is not allowlisted`);
	}

	const seen = new Set();
	for (const [key, val] of parsed.searchParams.entries()) {
		if (seen.has(key)) throw new BridgeGuardError("FORBIDDEN_ACTION", `Duplicate query: ${key}`);
		seen.add(key);
		const rule = matchedRule.queries[key];
		if (!rule || !rule.pattern.test(val)) {
			throw new BridgeGuardError("FORBIDDEN_ACTION", `Invalid query parameter: ${key}`);
		}
	}
	for (const [key, rule] of Object.entries(matchedRule.queries)) {
		if (rule.required && !seen.has(key)) {
			throw new BridgeGuardError("FORBIDDEN_ACTION", `Missing query parameter: ${key}`);
		}
	}

	return parsed.toString();
}

function assertParam(val, re, name) {
	if (typeof val !== "string" || !re.test(val)) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", `Invalid parameter: ${name}`);
	}
	return val;
}

function assertAllowedParamKeys(p, allowedKeys) {
	for (const key of Object.keys(p)) {
		if (!allowedKeys.includes(key)) {
			throw new BridgeGuardError("FORBIDDEN_ACTION", `Unknown operation parameter: ${key}`);
		}
	}
}

export function buildOperationRequest(operation) {
	if (!operation || typeof operation !== "object") {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Invalid operation payload");
	}
	const op = operation.op;
	if (operation.params !== undefined && (typeof operation.params !== "object" || operation.params === null || Array.isArray(operation.params))) {
		throw new BridgeGuardError("FORBIDDEN_ACTION", "Invalid operation params");
	}
	const p = operation.params ?? {};
	let path = "";
	const search = new URLSearchParams();
	let redirect = "manual";
	let binary = false;

	switch (op) {
		case "getTimetable": {
			assertAllowedParamKeys(p, ["risyunen", "kikanCd"]);
			path = "/lms/timetable";
			if (p.risyunen !== undefined) search.set("risyunen", assertParam(p.risyunen, YEAR_RE, "risyunen"));
			if (p.kikanCd !== undefined && p.kikanCd !== "") {
				search.set("kikanCd", assertParam(p.kikanCd, KIKAN_CD_RE, "kikanCd"));
			}
			break;
		}
		case "probeAuthTimetable": {
			assertAllowedParamKeys(p, []);
			path = "/lms/timetable";
			redirect = "follow";
			break;
		}
		case "getTasks": {
			assertAllowedParamKeys(p, []);
			path = "/lms/task";
			break;
		}
		case "getCourse": {
			assertAllowedParamKeys(p, ["idnumber"]);
			path = "/lms/course";
			search.set("idnumber", assertParam(p.idnumber, COURSE_ID_RE, "idnumber"));
			break;
		}
		case "getAnnouncement": {
			assertAllowedParamKeys(p, ["idnumber", "informationId"]);
			path = "/lms/coursetop/information/listdetail";
			search.set("idnumber", assertParam(p.idnumber, COURSE_ID_RE, "idnumber"));
			search.set("informationId", assertParam(p.informationId, NUMERIC_ID_RE, "informationId"));
			break;
		}
		case "getReport": {
			assertAllowedParamKeys(p, ["idnumber", "reportId"]);
			path = "/lms/course/report/submission";
			search.set("idnumber", assertParam(p.idnumber, COURSE_ID_RE, "idnumber"));
			search.set("reportId", assertParam(p.reportId, NUMERIC_ID_RE, "reportId"));
			break;
		}
		case "getTestResult": {
			assertAllowedParamKeys(p, ["idnumber", "examinationId"]);
			path = "/lms/course/examination/takeresult";
			search.set("idnumber", assertParam(p.idnumber, COURSE_ID_RE, "idnumber"));
			search.set("examinationId", assertParam(p.examinationId, NUMERIC_ID_RE, "examinationId"));
			break;
		}
		case "makeTempFile": {
			assertAllowedParamKeys(p, ["fileName", "objectName", "id", "idnumber"]);
			path = "/lms/course/make/tempfile";
			search.set("fileName", assertParam(p.fileName, NONEMPTY_QUERY_TEXT_RE, "fileName"));
			search.set("objectName", assertParam(p.objectName, OBJECT_NAME_RE, "objectName"));
			search.set("id", assertParam(p.id, NUMERIC_ID_RE, "id"));
			search.set("idnumber", assertParam(p.idnumber, COURSE_ID_RE, "idnumber"));
			break;
		}
		case "downloadMaterialFile": {
			assertAllowedParamKeys(p, ["fileName", "fileId", "idnumber", "resourceId", "contentId", "endDate"]);
			const fileName = assertParam(p.fileName, NONEMPTY_QUERY_TEXT_RE, "fileName");
			path = `/lms/course/material/setfiledown/${makeSafeDownloadSegment(fileName)}`;
			search.set("fileName", fileName);
			search.set("fileId", assertParam(p.fileId, TEMP_FILE_ID_RE, "fileId"));
			search.set("idnumber", assertParam(p.idnumber, COURSE_ID_RE, "idnumber"));
			search.set("resourceId", assertParam(p.resourceId, NUMERIC_ID_RE, "resourceId"));
			search.set("screen", "1");
			search.set("contentId", assertParam(p.contentId, NUMERIC_ID_RE, "contentId"));
			search.set("endDate", assertParam(p.endDate, END_DATE_RE, "endDate"));
			binary = true;
			break;
		}
		case "downloadReportAttachment": {
			assertAllowedParamKeys(p, ["reportId", "idnumber", "downloadFileName", "objectName"]);
			const dlName = assertParam(p.downloadFileName, NONEMPTY_QUERY_TEXT_RE, "downloadFileName");
			path = `/lms/course/report/submission_download/${makeSafeDownloadSegment(dlName)}`;
			search.set("reportId", assertParam(p.reportId, NUMERIC_ID_RE, "reportId"));
			search.set("idnumber", assertParam(p.idnumber, COURSE_ID_RE, "idnumber"));
			search.set("downloadFileName", dlName);
			search.set("objectName", assertParam(p.objectName, OBJECT_NAME_RE, "objectName"));
			search.set("downloadMode", "");
			binary = true;
			break;
		}
		default:
			throw new BridgeGuardError("FORBIDDEN_ACTION", `Unsupported operation: ${String(op)}`);
	}

	const url = new URL(path, UTOL_ORIGIN);
	url.search = search.toString();
	return {
		url: assertAllowlistedUtolGetUrl(url.toString(), "GET"),
		redirect,
		binary,
	};
}
