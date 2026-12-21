import { DocumentQuillIndex } from "../quill.js";
import { assertValidAnnouncementFragment } from "./guards.js";

export interface AnnouncementDetailParseResult {
	courseId: string;
	informationId: string;
	title: string;
	postedAt?: string;
	author?: string;
	bodyMarkdown: string;
	warnings: string[];
}

function cleanText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function parseAnnouncementFragmentHtml(
	html: string,
	courseId: string,
	informationId: string,
): AnnouncementDetailParseResult {
	const $ = assertValidAnnouncementFragment(html);
	const quillIndex = new DocumentQuillIndex($);

	let title = cleanText($("#osiraseTitle").first().text());
	let postedAt: string | undefined;
	let author: string | undefined;
	let bodyMarkdown = "";
	const warnings: string[] = [];

	$("#info_preview_coursetop dl.contents-list > div.contents-detail").each((_idx, rowEl) => {
		const row = $(rowEl);
		const label = cleanText(row.children("dt").first().text());
		const dd = row.children("dd").first();
		if (dd.length === 0) return;

		if (label === "タイトル" && !title) {
			title = cleanText(dd.text());
		} else if (label === "掲示日") {
			postedAt = cleanText(dd.text()) || undefined;
		} else if (label === "発信者") {
			author = cleanText(dd.text()) || undefined;
		} else if (label === "内容") {
			const editor = dd.find("#topInofrmationDetailParts, [id*='Editor']").first();
			if (editor.length > 0) {
				const res = quillIndex.resolveEditor($, editor);
				bodyMarkdown = res.markdown;
				warnings.push(...res.warnings);
			} else {
				bodyMarkdown = cleanText(dd.text());
			}
		}
	});

	return {
		courseId,
		informationId,
		title,
		...(postedAt ? { postedAt } : {}),
		...(author ? { author } : {}),
		bodyMarkdown,
		warnings,
	};
}
