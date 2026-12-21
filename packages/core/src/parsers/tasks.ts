import { UtolError } from "../errors.js";
import { COURSE_ID_RE, NUMERIC_ID_RE, UTOL_ORIGIN } from "../operations.js";
import { assertValidUtolFullPageHtml } from "./guards.js";

export type UtolTaskKind = "report" | "examination" | "survey" | "unknown";

export interface UtolTaskItem {
	kind: UtolTaskKind;
	kindLabel: string;
	courseId: string;
	courseTitle: string;
	contentId: string;
	title: string;
	startAt?: string;
	deadlineAt?: string;
	statusText: string;
	submitted: boolean;
	noSubmissionFlag: boolean;
}

export interface TaskCourseOption {
	courseId: string;
	title: string;
}

export interface TasksParseResult {
	tasks: UtolTaskItem[];
	courseOptions: TaskCourseOption[];
	filterWarning?: string;
}

function cleanText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function parseHrefParams(href: string | undefined): URLSearchParams | null {
	if (!href) return null;
	try {
		return new URL(href, UTOL_ORIGIN).searchParams;
	} catch {
		return null;
	}
}

function resolveKind(contentsTypeAttr: string | undefined, label: string): UtolTaskKind {
	if (contentsTypeAttr === "1" || label === "課題") return "report";
	if (contentsTypeAttr === "2" || label === "テスト") return "examination";
	if (contentsTypeAttr === "3" || label === "アンケート") return "survey";
	return "unknown";
}

export function parseTasksHtml(html: string): TasksParseResult {
	const $ = assertValidUtolFullPageHtml(html);
	if ($("#taskList").length === 0 && $("form#onlineCourseForm").length === 0) {
		throw new UtolError("PARSE_ERROR", "Missing task list container in /lms/task HTML");
	}

	const courseOptions: TaskCourseOption[] = [];
	const seenCourseIds = new Set<string>();
	$('select[name="selectedIdnumber"] option').each((_idx, optEl) => {
		const value = ($(optEl).attr("value") ?? "").trim();
		if (COURSE_ID_RE.test(value) && !seenCourseIds.has(value)) {
			seenCourseIds.add(value);
			courseOptions.push({
				courseId: value,
				title: cleanText($(optEl).text()),
			});
		}
	});

	// Inspect server-rendered filter state so partial views don't silently masquerade as complete
	const filterWarnings: string[] = [];
	const selectedCourse = ($('select[name="selectedIdnumber"]').val()?.toString() ?? "").trim();
	if (selectedCourse !== "") {
		filterWarnings.push(`selectedIdnumber filter active (${selectedCourse})`);
	}
	const selectedType = ($('select[name="selectedContentType"]').val()?.toString() ?? "ALL").trim();
	if (selectedType !== "" && selectedType !== "ALL") {
		filterWarnings.push(`selectedContentType filter active (${selectedType})`);
	}
	const statusBoxes = $('input[name="selectedSubmitStatus"][type="checkbox"]');
	if (statusBoxes.length > 0) {
		const unchecked: string[] = [];
		statusBoxes.each((_idx, cbEl) => {
			if (!$(cbEl).is(":checked")) {
				unchecked.push(($(cbEl).attr("value") ?? "").trim() || "unknown");
			}
		});
		if (unchecked.length > 0) {
			filterWarnings.push(`unchecked submit status filters: ${unchecked.join(",")}`);
		}
	}

	const tasks: UtolTaskItem[] = [];
	$("#taskList div.result_list_line").each((_idx, rowEl) => {
		const row = $(rowEl);
		const courseLink = row.find(".tasklist-course a.link-txt").first();
		const courseHrefParams = parseHrefParams(courseLink.attr("href"));
		const statusAnchor = row.find(".tasklist-status a.noSubmissionData").first();

		const courseId = (
			statusAnchor.attr("data-idnumber") ??
			courseHrefParams?.get("idnumber") ??
			""
		).trim();
		if (!COURSE_ID_RE.test(courseId)) return;

		const courseTitle = cleanText(
			courseLink.find("span").first().text() || row.find(".tasklist-course").text(),
		);
		const kindLabel = cleanText(row.find(".tasklist-contents").first().text());
		const kind = resolveKind(statusAnchor.attr("data-contentstype")?.trim(), kindLabel);

		const titleLink = row.find(".tasklist-title a.link-txt.title").first();
		const titleHrefParams = parseHrefParams(titleLink.attr("href"));
		const title = cleanText(
			titleLink.find("span").first().text() ||
				titleLink.text() ||
				row.find(".tasklist-title").text(),
		);

		const rawContentId = (
			statusAnchor.attr("data-contentid") ??
			titleHrefParams?.get("reportId") ??
			titleHrefParams?.get("examinationId") ??
			titleHrefParams?.get("surveyId") ??
			""
		).trim();
		if (!NUMERIC_ID_RE.test(rawContentId)) return;

		const deadlineContainer = row.find(".tasklist-deadline").first();
		const startAt = cleanText(deadlineContainer.children("span").first().text());
		const deadlineAt = cleanText(deadlineContainer.find("span.deadline").first().text());

		const statusText = cleanText(
			statusAnchor.text() || row.find(".tasklist-status").clone().children(".contents-hidden").remove().end().text(),
		);
		const hiddenStatus = cleanText(row.find(".tasklist-status .contents-hidden.status").first().text());

		// Real UTOL sets data-nosubmissionflag="1" on normal unsubmitted rows as a toggle argument,
		// so "提出不要" must come from the rendered status text rather than data-nosubmissionflag.
		const noSubmissionFlag = statusText.includes("提出不要");
		const submitted =
			hiddenStatus === "1" || statusText.includes("提出済") || statusText.includes("解答済");

		tasks.push({
			kind,
			kindLabel,
			courseId,
			courseTitle,
			contentId: rawContentId,
			title,
			...(startAt ? { startAt } : {}),
			...(deadlineAt ? { deadlineAt } : {}),
			statusText,
			submitted,
			noSubmissionFlag,
		});
	});

	return {
		tasks,
		courseOptions,
		...(filterWarnings.length > 0 ? { filterWarning: filterWarnings.join("; ") } : {}),
	};
}
