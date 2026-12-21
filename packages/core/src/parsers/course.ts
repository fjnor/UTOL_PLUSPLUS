import { UtolError } from "../errors.js";
import {
	COURSE_ID_RE,
	NUMERIC_ID_RE,
	OBJECT_NAME_RE,
	UTOL_ORIGIN,
} from "../operations.js";
import { DocumentQuillIndex } from "../quill.js";
import { assertValidUtolFullPageHtml } from "./guards.js";

export interface CourseAnnouncementSummary {
	informationId: string;
	title: string;
	periodStart?: string;
	periodEnd?: string;
}

export interface CourseReportSummary {
	reportId: string;
	title: string;
	startAt?: string;
	deadlineAt?: string;
	resubmissionDeadline?: string;
	statusText: string;
}

export type MaterialResourceItem =
	| {
			kind: "external_link";
			title: string;
			url: string;
			updatedAt?: string;
	  }
	| {
			kind: "utol_file";
			attachmentRef: string;
			fileName: string;
			resourceId: string;
			contentId: string;
			objectName: string;
			endDate: string;
			scanStatus: string;
			virusScanUnavailable: boolean;
			updatedAt?: string;
	  };

export interface CourseMaterialItem {
	materialId: string;
	title: string;
	publicStart?: string;
	publicEnd?: string;
	descriptionMarkdown: string;
	resources: MaterialResourceItem[];
	warnings: string[];
}

export interface CourseTestSummary {
	examinationId: string;
	title: string;
	periodStart?: string;
	periodEnd?: string;
	statusText: string;
	resultViewable: boolean;
}

export interface CourseDetailParseResult {
	courseId: string;
	title: string;
	syllabusUrl?: string;
	memo?: string;
	announcements: CourseAnnouncementSummary[];
	reports: CourseReportSummary[];
	materials: CourseMaterialItem[];
	tests: CourseTestSummary[];
	warnings: string[];
}

function cleanText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function sanitizeSyllabusUrl(rawHref: string | undefined): string | undefined {
	if (!rawHref) return undefined;
	try {
		const url = new URL(rawHref, UTOL_ORIGIN);
		if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
		// Strip user-specific UTAS identifier if present
		url.searchParams.delete("lms_c_cd");
		return url.toString();
	} catch {
		return undefined;
	}
}

export function buildMaterialAttachmentRef(
	courseId: string,
	materialId: string,
	resourceId: string,
	objectName: string,
): string | undefined {
	const match = objectName.match(OBJECT_NAME_RE);
	const uuid = match?.[1];
	if (!uuid) return undefined;
	return `mat:${courseId}:${materialId}:${resourceId}:${uuid.toLowerCase()}`;
}

export function parseCourseHtml(
	html: string,
	courseId: string,
	memo?: string,
): CourseDetailParseResult {
	const $ = assertValidUtolFullPageHtml(html);
	const titleEl = $("h1.course-title-txt").first();
	if (titleEl.length === 0) {
		throw new UtolError("PARSE_ERROR", "Missing course title header in course HTML");
	}
	const quillIndex = new DocumentQuillIndex($);
	const warnings: string[] = [];

	const title = cleanText(titleEl.text());
	const syllabusUrl = sanitizeSyllabusUrl($("a#course_syllabus_link").attr("href"));

	// 1. Announcements
	const announcements: CourseAnnouncementSummary[] = [];
	$("#information #informationList .course-result-list").each((_idx, rowEl) => {
		const row = $(rowEl);
		const link = row.find("a.course-view-information-name").first();
		const onclick = link.attr("onclick") ?? "";
		const idMatch = onclick.match(/InfoDetailCourseTop\s*\([^,]+,\s*(\d+)\s*\)/);
		const infoId = idMatch?.[1];
		if (!infoId || !NUMERIC_ID_RE.test(infoId)) return;

		const periodSpans = row
			.find(".course-view-information-period > span")
			.filter((_i, el) => !$(el).hasClass("contents-time-to"));
		const periodStart = cleanText(periodSpans.eq(0).text());
		const periodEnd = cleanText(periodSpans.eq(1).text());

		announcements.push({
			informationId: infoId,
			title: cleanText(link.text()),
			...(periodStart ? { periodStart } : {}),
			...(periodEnd ? { periodEnd } : {}),
		});
	});

	// 2. Reports
	const reports: CourseReportSummary[] = [];
	$("#report #reportList .sortReportBlock, #report #reportList .course-result-list").each((_idx, rowEl) => {
		const row = $(rowEl);
		const targetEl = row.is('[id^="direct_report_"]')
			? row
			: row.find('[id^="direct_report_"]').first();
		const idAttr = targetEl.attr("id") ?? "";
		let reportId = idAttr.match(/^direct_report_(\d+)$/)?.[1] ?? "";

		const nameEl = row.find(".course-view-report-name").first();
		const href = nameEl.attr("href");
		if (!reportId && href) {
			try {
				reportId = new URL(href, UTOL_ORIGIN).searchParams.get("reportId") ?? "";
			} catch {
				// ignore malformed href
			}
		}
		if (!NUMERIC_ID_RE.test(reportId)) return;

		const statusEl = row.find(".course-view-report-status").first();
		const statusText = cleanText(statusEl.find("em").text() || statusEl.text());
		const startAt = cleanText(row.find(".course-view-report-time-start.timeStart").first().text());
		const deadlineAt = cleanText(row.find(".course-view-report-time-end.timeEnd").first().text());
		const resubmissionDeadline = cleanText(
			row.find(".course-view-report-resubmission-deadline").first().text(),
		);

		reports.push({
			reportId,
			title: cleanText(nameEl.text()),
			...(startAt ? { startAt } : {}),
			...(deadlineAt ? { deadlineAt } : {}),
			...(resubmissionDeadline ? { resubmissionDeadline } : {}),
			statusText,
		});
	});

	// 3. Inline Materials (scoped by div.material[id] so editor order N never mismatches materialId)
	const materials: CourseMaterialItem[] = [];
	$("#courseContent #materialList div.material[id]").each((_idx, matEl) => {
		const mat = $(matEl);
		const materialId = (mat.attr("id") ?? "").trim();
		if (!NUMERIC_ID_RE.test(materialId)) return;

		const heading = cleanText(
			mat.find(`#direct_material_${materialId} h3`).first().text() || mat.find("h3").first().text(),
		);
		const periodSpans = mat
			.find(".contents-material-header-txt-public-period")
			.parent()
			.find(".contents-input-area > span");
		const publicStart = cleanText(periodSpans.eq(0).text());
		const publicEnd = cleanText(periodSpans.eq(1).text());

		const editorDiv = mat.find('[id^="materialContentsBodyEditor"]').first();
		const quillRes = quillIndex.resolveEditor($, editorDiv);
		warnings.push(...quillRes.warnings);

		const resources: MaterialResourceItem[] = [];
		mat.find(".materialCss").each((_rIdx, resEl) => {
			const resRow = $(resEl);
			const updatedAt = cleanText(resRow.find(".course-view-material-update").first().text());

			const extLink = resRow.find("a.material-file-name[href]").first();
			if (extLink.length > 0) {
				const rawHref = extLink.attr("href") ?? "";
				try {
					const parsed = new URL(rawHref, UTOL_ORIGIN);
					if (parsed.protocol === "https:" || parsed.protocol === "http:") {
						resources.push({
							kind: "external_link",
							title: cleanText(extLink.text()),
							url: parsed.toString(),
							...(updatedAt ? { updatedAt } : {}),
						});
					}
				} catch {
					// skip unsafe / invalid link
				}
				return;
			}

			const fileContainer = resRow.find(".course-view-material-file-name").first();
			if (fileContainer.length === 0) return;

			const fileName =
				cleanText(fileContainer.find(".fileName").first().text()) ||
				cleanText(fileContainer.find("label.material-file-name").first().text());
			const objectName = fileContainer.find(".objectName").first().text().trim();
			const resourceId = fileContainer.find(".resource_Id").first().text().trim();
			const scanStatus = fileContainer.find(".scanStatus").first().text().trim();
			const endDate = fileContainer.find(".openEndDate").first().text().trim();
			const contentId =
				(fileContainer.find("#dlMaterialId").first().attr("value") ?? "").trim() || materialId;

			const attachmentRef = buildMaterialAttachmentRef(
				courseId,
				materialId,
				resourceId,
				objectName,
			);
			if (!attachmentRef || !fileName || !NUMERIC_ID_RE.test(resourceId) || !NUMERIC_ID_RE.test(contentId)) {
				return;
			}

			resources.push({
				kind: "utol_file",
				attachmentRef,
				fileName,
				resourceId,
				contentId,
				objectName,
				endDate,
				scanStatus,
				virusScanUnavailable: scanStatus === "9",
				...(updatedAt ? { updatedAt } : {}),
			});
		});

		materials.push({
			materialId,
			title: heading,
			...(publicStart ? { publicStart } : {}),
			...(publicEnd ? { publicEnd } : {}),
			descriptionMarkdown: quillRes.markdown,
			resources,
			warnings: quillRes.warnings,
		});
	});

	// 4. Tests (link-driven takeresult detection only)
	const tests: CourseTestSummary[] = [];
	$('#examination div[id^="direct_examination_"]').each((_idx, testEl) => {
		const row = $(testEl);
		const idMatch = (row.attr("id") ?? "").match(/^direct_examination_(\d+)$/);
		const examinationId = idMatch?.[1] ?? "";
		if (!NUMERIC_ID_RE.test(examinationId)) return;

		const nameEl = row.find(".course-view-examination-name").first();
		const titleText = cleanText(nameEl.text());
		const periodSpans = row
			.find(".course-view-examination-period > span")
			.filter((_i, el) => !$(el).hasClass("contents-time-to"));
		const periodStart = cleanText(periodSpans.eq(0).text());
		const periodEnd = cleanText(periodSpans.eq(1).text());
		const statusEl = row.find(".course-view-examination-submission-status").first();
		const statusText = cleanText(statusEl.find("em").text() || statusEl.text());

		// Strictly link-driven check: only true if an actual <a href> targets takeresult for this courseId + examinationId
		let resultViewable = false;
		const candidateLinks = [
			nameEl.attr("href"),
			...row
				.find(".control-list-txt a.control-menu-colomn")
				.toArray()
				.map((a) => $(a).attr("href")),
		];
		for (const href of candidateLinks) {
			if (!href) continue;
			try {
				const u = new URL(href, UTOL_ORIGIN);
				if (
					u.origin === UTOL_ORIGIN &&
					u.pathname === "/lms/course/examination/takeresult" &&
					u.searchParams.get("idnumber") === courseId &&
					u.searchParams.get("examinationId") === examinationId
				) {
					resultViewable = true;
					break;
				}
			} catch {
				// ignore malformed href
			}
		}

		tests.push({
			examinationId,
			title: titleText,
			...(periodStart ? { periodStart } : {}),
			...(periodEnd ? { periodEnd } : {}),
			statusText,
			resultViewable,
		});
	});

	if (!COURSE_ID_RE.test(courseId)) {
		warnings.push("Unexpected courseId format");
	}

	const cleanMemo = memo?.trim() ? memo.trim() : undefined;
	return {
		courseId,
		title,
		...(syllabusUrl ? { syllabusUrl } : {}),
		...(cleanMemo ? { memo: cleanMemo } : {}),
		announcements,
		reports,
		materials,
		tests,
		warnings,
	};
}
