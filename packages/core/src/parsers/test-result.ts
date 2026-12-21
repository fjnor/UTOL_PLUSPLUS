import { UtolError } from "../errors.js";
import { DocumentQuillIndex } from "../quill.js";
import { assertValidUtolFullPageHtml } from "./guards.js";

export interface TestQuestionResultItem {
	questionNumber: string;
	title?: string;
	promptMarkdown: string;
	submittedAnswer?: string;
	correctAnswer?: string;
	explanationMarkdown?: string;
	feedback?: string;
	score?: string;
}

export interface TestResultParseResult {
	courseId: string;
	examinationId: string;
	title: string;
	status?: string;
	submittedAt?: string;
	questions: TestQuestionResultItem[];
	warnings: string[];
}

function cleanText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function parseTestResultHtml(
	html: string,
	courseId: string,
	examinationId: string,
): TestResultParseResult {
	const $ = assertValidUtolFullPageHtml(html);
	if ($("form#examinationTakeResultForm").length === 0 && $(".questionNo").length === 0) {
		throw new UtolError("PARSE_ERROR", "Missing test result structure in HTML");
	}
	const quillIndex = new DocumentQuillIndex($);
	const warnings: string[] = [];

	let title = "";
	let status: string | undefined;
	let submittedAt: string | undefined;

	// Exam-level header details sit outside question blocks (.questionNo).
	// Whitelist header metadata ONLY; explicitly omit 学生証番号/(ユーザID) and any personal identifiers.
	$("div.contents-detail").each((_idx, rowEl) => {
		const row = $(rowEl);
		if (row.closest("div.block").find(".questionNo").length > 0) return;
		const label = cleanText(row.children(".contents-header, dt").first().text());
		const value = cleanText(row.children(".contents-input-area, dd").first().text());
		if (label === "タイトル" && !title) title = value;
		else if (label === "ステータス" && !status) status = value || undefined;
		else if (label === "解答日時" && !submittedAt) submittedAt = value || undefined;
	});

	const questions: TestQuestionResultItem[] = [];
	$("div.block").each((_idx, blkEl) => {
		const blk = $(blkEl);
		const qNoEl = blk.find(".block-title-txt.questionNo").first();
		if (qNoEl.length === 0) return;

		const questionNumber = cleanText(qNoEl.text());
		let qTitle: string | undefined;
		let promptMarkdown = "";
		let submittedAnswer: string | undefined;
		let correctAnswer: string | undefined;
		let explanationMarkdown: string | undefined;
		let feedback: string | undefined;
		const score = cleanText(blk.find(".scoreItem").first().text()) || undefined;

		blk.find("div.contents-detail.contents-vertical").each((_rIdx, rowEl) => {
			const row = $(rowEl);
			const label = cleanText(row.children(".contents-header, dt").first().text());
			const body = row.children(".contents-input-area, dd").first();
			if (body.length === 0) return;

			switch (label) {
				case "タイトル":
					qTitle = cleanText(body.text()) || undefined;
					break;
				case "問題文": {
					const editor = body.find('[id^="examinationTextBodyEditor_"]').first();
					const res = quillIndex.resolveEditor($, editor);
					promptMarkdown = res.markdown || cleanText(body.text());
					warnings.push(...res.warnings);
					break;
				}
				case "解答内容":
					submittedAnswer =
						cleanText(body.find(".contents-question-answer").first().text() || body.text()) ||
						undefined;
					break;
				case "正解":
					correctAnswer = cleanText(body.text()) || undefined;
					break;
				case "解説文": {
					const editor = body.find('[id^="explainTextBodyEditor_"]').first();
					const res = quillIndex.resolveEditor($, editor);
					explanationMarkdown = (res.markdown || cleanText(body.text())) || undefined;
					warnings.push(...res.warnings);
					break;
				}
				case "フィードバックコメント":
					feedback = cleanText(body.text()) || undefined;
					break;
				default:
					break;
			}
		});

		questions.push({
			questionNumber,
			...(qTitle ? { title: qTitle } : {}),
			promptMarkdown,
			...(submittedAnswer ? { submittedAnswer } : {}),
			...(correctAnswer ? { correctAnswer } : {}),
			...(explanationMarkdown ? { explanationMarkdown } : {}),
			...(feedback ? { feedback } : {}),
			...(score ? { score } : {}),
		});
	});

	return {
		courseId,
		examinationId,
		title,
		...(status ? { status } : {}),
		...(submittedAt ? { submittedAt } : {}),
		questions,
		warnings,
	};
}
