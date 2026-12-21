import { UtolError } from "../errors.js";
import { COURSE_ID_RE } from "../operations.js";
import { DocumentQuillIndex } from "../quill.js";
import { assertValidUtolFullPageHtml } from "./guards.js";

export interface CourseScheduleSlot {
	dayOfWeek: number;
	dayLabel: string;
	period: number;
}

export interface TimetableCourseItem {
	courseId: string;
	title: string;
	instructors: string[];
	schedules: CourseScheduleSlot[];
	isIntensive: boolean;
	notices: string[];
	memo?: string;
}

export interface TimetableParseResult {
	year?: string;
	termCode?: string;
	courses: TimetableCourseItem[];
	importantNoticeMarkdown?: string;
	warnings: string[];
}

const DAY_LABELS: Record<number, string> = {
	1: "月",
	2: "火",
	3: "水",
	4: "木",
	5: "金",
	6: "土",
};

function cleanText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function parseTimetableHtml(
	html: string,
	memos?: Record<string, string>,
): TimetableParseResult {
	const $ = assertValidUtolFullPageHtml(html);
	if (
		$("form#selectTimetable").length === 0 &&
		$("table.div-table.contents-detail").length === 0 &&
		$("div.div-table.timetable-other-course").length === 0
	) {
		throw new UtolError("PARSE_ERROR", "Missing timetable structure in HTML");
	}
	const warnings: string[] = [];

	const yearVal = cleanText($("select#nendo option[selected]").attr("value") ?? $("select#nendo").val()?.toString() ?? "");
	const termVal = cleanText(
		$("select[name='kikanCd'] option[selected]").attr("value") ??
			$("select[name='kikanCd']").val()?.toString() ??
			"",
	);

	const byCourse = new Map<string, TimetableCourseItem>();

	const upsertCourse = (
		courseId: string,
		title: string,
		instructors: string[],
		notices: string[],
		slot: CourseScheduleSlot | null,
		isIntensive: boolean,
	) => {
		if (!COURSE_ID_RE.test(courseId)) return;
		const existing = byCourse.get(courseId);
		const memo = memos?.[courseId]?.trim() ? memos[courseId].trim() : undefined;
		if (!existing) {
			byCourse.set(courseId, {
				courseId,
				title,
				instructors: [...new Set(instructors.filter(Boolean))],
				schedules: slot ? [slot] : [],
				isIntensive,
				notices: [...new Set(notices.filter(Boolean))],
				...(memo ? { memo } : {}),
			});
			return;
		}
		if (!existing.title && title) existing.title = title;
		for (const inst of instructors) {
			if (inst && !existing.instructors.includes(inst)) existing.instructors.push(inst);
		}
		for (const note of notices) {
			if (note && !existing.notices.includes(note)) existing.notices.push(note);
		}
		if (
			slot &&
			!existing.schedules.some(
				(s) => s.dayOfWeek === slot.dayOfWeek && s.period === slot.period,
			)
		) {
			existing.schedules.push(slot);
		}
		if (isIntensive) existing.isIntensive = true;
	};

	const form = $("form#selectTimetable");
	const findInScope = (selector: string) => (form.length > 0 ? form.find(selector) : $(selector));

	// 1. Grid courses (Mon..Sat x Periods 1..7)
	findInScope("table.div-table.contents-detail tr.div-table-data-row").each((rowIdx, rowEl) => {
		const row = $(rowEl);
		const periodText = cleanText(row.find(".div-table-colomn-period").first().text()).normalize("NFKC");
		const periodMatch = periodText.match(/(\d+)/);
		const period = periodMatch ? Number(periodMatch[1]) : rowIdx + 1;

		row.find("td.div-table-cell").each((_cellIdx, cellEl) => {
			const cell = $(cellEl);
			const classAttr = cell.attr("class") ?? "";
			const yobiMatch = classAttr.match(/\b([1-6])-yobicol\b/);
			const dayOfWeek = yobiMatch ? Number(yobiMatch[1]) : 0;
			const dayLabel = DAY_LABELS[dayOfWeek] ?? "";

			cell.find(".timetable-course-top-btn[id]").each((_btnIdx, btnEl) => {
				const btn = $(btnEl);
				const courseId = (btn.attr("id") ?? "").trim();
				const title = cleanText(btn.children("a.bold-txt").first().text() || btn.text());

				const nextSibling = btn.next();
				const detail = nextSibling.hasClass("div-table-cell-detail")
					? nextSibling
					: btn.parent().find(".div-table-cell-detail").first();

				// Ignore injected extension nodes (a.task, .utolpp-*) by only inspecting direct UTOL spans/notices
				const instructors: string[] = [];
				const notices: string[] = [];

				if (detail.length > 0) {
					detail.children("div").each((_dIdx, divEl) => {
						const div = $(divEl);
						if (div.hasClass("utolpp-memo-card") || div.hasClass("utolpp-memo-editor")) return;
						if (div.hasClass("div-table-cell-info-utas") || div.hasClass("rishu-emergency-text")) {
							const txt = cleanText(div.text());
							if (txt) notices.push(txt);
							return;
						}
						div.find("span").each((_sIdx, spanEl) => {
							const span = $(spanEl);
							if (
								span.hasClass("div-table-cell-info-utas") ||
								span.hasClass("rishu-emergency-text")
							) {
								const txt = cleanText(span.text());
								if (txt) notices.push(txt);
								return;
							}
							const txt = cleanText(span.text());
							if (txt) instructors.push(txt);
						});
					});
					detail.find(".div-table-cell-info-utas, .rishu-emergency-text").each((_nIdx, nEl) => {
						const txt = cleanText($(nEl).text());
						if (txt) notices.push(txt);
					});
				}

				const slot = dayOfWeek >= 1 && dayOfWeek <= 6 ? { dayOfWeek, dayLabel, period } : null;
				upsertCourse(courseId, title, instructors, notices, slot, false);
			});
		});
	});

	// 2. Intensive / Other courses
	findInScope("div.div-table.timetable-other-course .div-table-cell-row .timetable-course-top-btn[id]")
		.each((_idx, btnEl) => {
			const btn = $(btnEl);
			const courseId = (btn.attr("id") ?? "").trim();
			const title = cleanText(btn.children("a.bold-txt").first().text() || btn.text());
			const nextSibling = btn.next();
			const detail = nextSibling.hasClass("div-table-cell-detail")
				? nextSibling
				: btn.parent().find(".div-table-cell-detail").first();
			const instructors: string[] = [];
			detail.find("div > span").each((_sIdx, sEl) => {
				const txt = cleanText($(sEl).text());
				if (txt) instructors.push(txt);
			});
			upsertCourse(courseId, title, instructors, [], null, true);
		});

	// 3. Optional inline important notice embedded in timetable HTML
	let importantNoticeMarkdown: string | undefined;
	const importantEditor = $("#importantBodyEditor");
	if (importantEditor.length > 0) {
		const quillIndex = new DocumentQuillIndex($);
		const res = quillIndex.resolveEditor($, importantEditor.first());
		if (res.markdown) importantNoticeMarkdown = res.markdown;
		warnings.push(...res.warnings);
	}

	return {
		...(yearVal ? { year: yearVal } : {}),
		...(termVal ? { termCode: termVal } : {}),
		courses: [...byCourse.values()],
		...(importantNoticeMarkdown ? { importantNoticeMarkdown } : {}),
		warnings,
	};
}
