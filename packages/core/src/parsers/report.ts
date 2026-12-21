import { UtolError } from "../errors.js";
import { OBJECT_NAME_RE } from "../operations.js";
import { DocumentQuillIndex } from "../quill.js";
import { assertValidUtolFullPageHtml } from "./guards.js";

export interface ReportAttachmentItem {
	attachmentRef: string;
	fileName: string;
	objectName: string;
	scanStatus: string;
	virusScanUnavailable: boolean;
}

export interface ReportDetailParseResult {
	courseId: string;
	reportId: string;
	title: string;
	bodyMarkdown: string;
	submissionPeriod?: string;
	resubmissionDeadline?: string;
	lateSubmission?: string;
	aiUsagePolicy?: string;
	attachments: ReportAttachmentItem[];
	warnings: string[];
}

function cleanText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function buildReportAttachmentRef(
	courseId: string,
	reportId: string,
	objectName: string,
): string | undefined {
	const match = objectName.match(OBJECT_NAME_RE);
	const uuid = match?.[1];
	if (!uuid) return undefined;
	return `rep:${courseId}:${reportId}:${uuid.toLowerCase()}`;
}

export function parseReportHtml(
	html: string,
	courseId: string,
	reportId: string,
): ReportDetailParseResult {
	const $ = assertValidUtolFullPageHtml(html);
	if ($("h1.contents-title-txt").length === 0 && $("dl > div.contents-detail").length === 0) {
		throw new UtolError("PARSE_ERROR", "Missing report detail structure in HTML");
	}
	const quillIndex = new DocumentQuillIndex($);
	const warnings: string[] = [];

	let title = "";
	let bodyMarkdown = "";
	let submissionPeriod: string | undefined;
	let resubmissionDeadline: string | undefined;
	let lateSubmission: string | undefined;
	let aiUsagePolicy: string | undefined;
	const attachments: ReportAttachmentItem[] = [];

	// Strictly whitelist description fields inside the report metadata <dl>; never inspect form#reportSubmissionForm hidden inputs (_csrf, _cid, personalId)
	$("dl > div.contents-detail.contents-vertical").each((_idx, rowEl) => {
		const row = $(rowEl);
		const label = cleanText(row.children("dt.contents-header").first().text());
		const dd = row.children("dd.contents-input-area").first();
		if (dd.length === 0) return;

		switch (label) {
			case "タイトル":
				title = cleanText(dd.text());
				break;
			case "内容": {
				const editor = dd.find("#bodyEditor").first();
				const res = quillIndex.resolveEditor($, editor);
				bodyMarkdown = res.markdown;
				warnings.push(...res.warnings);
				break;
			}
			case "提出期間":
				submissionPeriod = cleanText(dd.text()) || undefined;
				break;
			case "再提出期限":
				resubmissionDeadline = cleanText(dd.text()) || undefined;
				break;
			case "期間外提出":
				lateSubmission = cleanText(dd.text()) || undefined;
				break;
			case "AI利用範囲":
				aiUsagePolicy = cleanText(dd.find(".inquiry-detail").first().text() || dd.text()) || undefined;
				break;
			case "添付ファイル": {
				dd.find("div.link-txt.downloadFile").each((_aIdx, dlEl) => {
					const container = $(dlEl).parent();
					const fileName =
						cleanText(container.find(".fileName").first().text()) || cleanText($(dlEl).text());
					const objectName = container.find(".objectName").first().text().trim();
					const scanStatus = container.find(".scanStatus").first().text().trim();
					const attachmentRef = buildReportAttachmentRef(courseId, reportId, objectName);
					if (!attachmentRef || !fileName) return;

					attachments.push({
						attachmentRef,
						fileName,
						objectName,
						scanStatus,
						virusScanUnavailable: scanStatus === "9",
					});
				});
				break;
			}
			default:
				break;
		}
	});

	return {
		courseId,
		reportId,
		title,
		bodyMarkdown,
		...(submissionPeriod ? { submissionPeriod } : {}),
		...(resubmissionDeadline ? { resubmissionDeadline } : {}),
		...(lateSubmission ? { lateSubmission } : {}),
		...(aiUsagePolicy ? { aiUsagePolicy } : {}),
		attachments,
		warnings,
	};
}
