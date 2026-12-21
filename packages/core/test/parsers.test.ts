import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	parseAnnouncementFragmentHtml,
	parseCourseHtml,
	parseReportHtml,
	parseTasksHtml,
	parseTestResultHtml,
	parseTimetableHtml,
	UtolError,
	UtolService,
	type UtolFetcher,
} from "../src/index.js";

const COURSE_ID = "2026_0340_FEN-EE2c08L1_01";

describe("UTOL raw HTML parsers, structure guards, and PII whitelist", () => {
	it("parses timetable with full-width period digits, deduplicates multi-slot courses, ignores extension nodes, and reads intensive courses", () => {
		const html = `
		<html><head><title>時間割</title></head><body>
		<form id="selectTimetable">
			<select id="nendo"><option value="2026" selected>2026</option></select>
			<select name="kikanCd"><option value="0C" selected>A1</option></select>
			<table class="div-table contents-detail">
				<tr class="div-table-data-row">
					<th class="div-table-colomn-period">１時限</th>
					<td class="div-table-cell 1-yobicol">
						<div class="timetable-course-top-btn" id="${COURSE_ID}"><a class="bold-txt" href="javascript:void(0)">計算機システム</a></div>
						<div class="div-table-cell-detail">
							<div class="utolpp-memo-card">拡張メモカード</div>
							<a class="task">締切間近課題</a>
							<div><span>山田 太郎</span></div>
							<div class="div-table-cell-info-utas">教室変更あり</div>
						</div>
					</td>
				</tr>
				<tr class="div-table-data-row">
					<th class="div-table-colomn-period">２時限</th>
					<td class="div-table-cell 1-yobicol">
						<div class="timetable-course-top-btn" id="${COURSE_ID}"><a class="bold-txt" href="javascript:void(0)">計算機システム</a></div>
						<div class="div-table-cell-detail"><div><span>山田 太郎</span></div></div>
					</td>
				</tr>
			</table>
			<div class="div-table timetable-other-course">
				<div class="div-table-cell-row">
					<div class="timetable-course-top-btn" id="2026_00_99999_01"><a class="bold-txt">集中セミナー</a></div>
					<div class="div-table-cell-detail"><div><span>佐藤 花子</span></div></div>
				</div>
			</div>
		</form>
		</body></html>`;

		const parsed = parseTimetableHtml(html, { [COURSE_ID]: "来週小テスト" });
		expect(parsed.year).toBe("2026");
		expect(parsed.termCode).toBe("0C");
		expect(parsed.courses).toHaveLength(2);
		expect(parsed.courses[0]).toMatchObject({
			courseId: COURSE_ID,
			title: "計算機システム",
			instructors: ["山田 太郎"],
			schedules: [
				{ dayOfWeek: 1, dayLabel: "月", period: 1 },
				{ dayOfWeek: 1, dayLabel: "月", period: 2 },
			],
			notices: ["教室変更あり"],
			memo: "来週小テスト",
		});
		expect(parsed.courses[1]?.isIntensive).toBe(true);
	});

	it("handles real UTOL data-nosubmissionflag='1' on 未提出 rows accurately in unsubmittedOnly filtering", async () => {
		const html = `
		<html><head><title>提出状況一覧</title></head><body>
		<form id="onlineCourseForm">
			<select name="selectedIdnumber">
				<option value="" selected>すべて</option>
				<option value="${COURSE_ID}">計算機システム</option>
			</select>
			<select name="selectedContentType"><option value="ALL" selected>すべて</option></select>
			<input type="checkbox" name="selectedSubmitStatus" value="UNSUBMIT" checked />
			<input type="checkbox" name="selectedSubmitStatus" value="SUBMIT" />
			<div id="taskList">
				<div class="result_list_line sortBlock">
					<div class="tasklist-course"><a class="link-txt" href="/lms/course?idnumber=${COURSE_ID}"><span>計算機システム</span></a></div>
					<div class="tasklist-contents">課題</div>
					<div class="tasklist-title"><a class="link-txt title" href="/lms/course/report/submission?idnumber=${COURSE_ID}&reportId=123456"><span>レポート1</span></a></div>
					<div class="tasklist-deadline"><span>2026/12/01 09:00</span>～<span class="deadline">2026/12/20 23:59</span></div>
					<div class="tasklist-status">
						<a class="noSubmissionData" data-idnumber="${COURSE_ID}" data-contentstype="1" data-contentid="123456" data-nosubmissionflag="1">未提出</a>
						<div class="contents-hidden status">0</div>
					</div>
				</div>
				<div class="result_list_line sortBlock">
					<div class="tasklist-course"><a class="link-txt" href="/lms/course?idnumber=${COURSE_ID}"><span>計算機システム</span></a></div>
					<div class="tasklist-contents">テスト</div>
					<div class="tasklist-title"><a class="link-txt title" href="/lms/course/examination/taketop?idnumber=${COURSE_ID}&examinationId=222222&answerStatus=0"><span>小テスト1</span></a></div>
					<div class="tasklist-deadline"><span>2026/12/01 09:00</span>～<span class="deadline">2026/12/25 23:59</span></div>
					<div class="tasklist-status">
						<a class="noSubmissionData" data-idnumber="${COURSE_ID}" data-contentstype="2" data-contentid="222222" data-nosubmissionflag="0">提出不要</a>
						<div class="contents-hidden status">0</div>
					</div>
				</div>
				<div class="result_list_line sortBlock">
					<div class="tasklist-course"><a class="link-txt" href="/lms/course?idnumber=${COURSE_ID}"><span>計算機システム</span></a></div>
					<div class="tasklist-contents">課題</div>
					<div class="tasklist-title"><a class="link-txt title" href="/lms/course/report/submission?idnumber=${COURSE_ID}&reportId=333333"><span>提出済み課題</span></a></div>
					<div class="tasklist-deadline"><span>2026/12/01 09:00</span>～<span class="deadline">2026/12/28 23:59</span></div>
					<div class="tasklist-status">
						<a class="noSubmissionData" data-idnumber="${COURSE_ID}" data-contentstype="1" data-contentid="333333" data-nosubmissionflag="1">提出済</a>
						<div class="contents-hidden status">1</div>
					</div>
				</div>
			</div>
		</form>
		</body></html>`;

		const parsed = parseTasksHtml(html);
		expect(parsed.tasks).toHaveLength(3);
		expect(parsed.tasks[0]?.noSubmissionFlag).toBe(false);
		expect(parsed.tasks[1]?.noSubmissionFlag).toBe(true);
		expect(parsed.tasks[2]?.submitted).toBe(true);
		expect(parsed.filterWarning).toContain("SUBMIT");

		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "utol-tasks-"));
		try {
			const fetcher: UtolFetcher = {
				getStatus: async () => ({ mode: "bridge", bridgeConnected: true }),
				fetchText: async () => ({
					status: 200,
					url: "https://utol.ecc.u-tokyo.ac.jp/lms/task",
					redirected: false,
					contentType: "text/html",
					bodyText: html,
				}),
				fetchBinary: async () => {
					throw new Error("unused");
				},
				getCourseMemos: async () => ({}),
			};
			const svc = new UtolService(fetcher, { configDir: tmpDir, minRequestIntervalMs: 0 });
			const filtered = await svc.listTasks({ unsubmittedOnly: true });
			expect(filtered.tasks).toHaveLength(1);
			expect(filtered.tasks[0]?.contentId).toBe("123456");
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("parses course details with link-driven takeresult safety and UUID attachmentRefs", () => {
		const uuid = "12345678-1234-4234-8234-1234567890ab";
		const html = `
		<html><head><title>計算機システム | コーストップ</title></head><body>
		<h1 class="course-title-txt">工学部 計算機システム</h1>
		<a id="course_syllabus_link" href="https://catalog.he.u-tokyo.ac.jp/detail?code=123&lms_c_cd=9999999999">シラバス</a>
		<div id="information"><div id="informationList"><div class="course-result-list">
			<a class="course-view-information-name" onclick="InfoDetailCourseTop(event, 777111);">休講案内</a>
			<div class="course-view-information-period"><span>2026/12/01 00:00</span><span class="contents-time-to">〜</span><span>2026/12/31 23:59</span></div>
		</div></div></div>
		<div id="report"><div id="reportList">
			<div id="direct_report_654321" class="course-result-list sortReportBlock">
				<a class="course-view-report-name" href="/lms/course/report/submission?idnumber=${COURSE_ID}&reportId=654321">第1回課題</a>
				<span class="course-view-report-time-start timeStart">2026/12/01 09:00</span>
				<span class="course-view-report-time-end timeEnd">2026/12/20 23:59</span>
				<span class="course-view-report-status"><em>未提出</em></span>
			</div>
		</div></div>
		<div id="courseContent"><div id="materialList">
			<div class="material" id="888001">
				<div id="direct_material_888001"><h3>第1回資料</h3></div>
				<script>
					var _QuillUtil = {};
					_QuillUtil.materialContents_0 = (function(){ return new QuillUtil('materialContentsBodyEditor'+0, true); })();
					_QuillUtil.materialContents_0.setJsonData("{\\"ops\\":[{\\"insert\\":\\"予習してください\\"},{\\"insert\\":\\"\\\\n\\"}]}", 'reference');
				</script>
				<div id="materialContentsBodyEditor0"></div>
				<div class="materialCss">
					<div class="course-view-material-file-name">
						<label class="material-file-name fileDownload">講義スライド.pdf</label>
						<span class="fileName">講義スライド.pdf</span>
						<span class="objectName">2026/12/01/10/${uuid}</span>
						<span class="scanStatus">9</span>
						<span class="resource_Id">4445556</span>
						<span class="openEndDate">2026/12/31 23:59</span>
						<input id="dlMaterialId" value="888001" />
					</div>
				</div>
				<div class="materialCss">
					<a class="material-file-name" href="https://docs.google.com/presentation/d/abc" target="_blank">参考スライド</a>
				</div>
			</div>
		</div></div>
		<div id="examination">
			<div id="direct_examination_111001" class="course-result-list">
				<a class="course-view-examination-name" href="/lms/course/examination/taketop?idnumber=${COURSE_ID}&examinationId=111001&answerStatus=0">小テスト1</a>
				<div class="course-view-examination-submission-status"><em>未解答</em></div>
			</div>
			<div id="direct_examination_111002" class="course-result-list">
				<a class="course-view-examination-name" href="/lms/course/examination/takeresult?idnumber=${COURSE_ID}&examinationId=111002">小テスト2</a>
				<div class="course-view-examination-submission-status"><em>提出済み</em></div>
			</div>
		</div>
		</body></html>`;

		const course = parseCourseHtml(html, COURSE_ID);
		expect(course.syllabusUrl).toBe("https://catalog.he.u-tokyo.ac.jp/detail?code=123");
		expect(course.syllabusUrl).not.toContain("lms_c_cd");
		expect(course.announcements[0]?.informationId).toBe("777111");
		expect(course.reports[0]?.reportId).toBe("654321");
		expect(course.materials[0]?.descriptionMarkdown).toBe("予習してください");
		expect(course.materials[0]?.resources[0]).toMatchObject({
			kind: "utol_file",
			attachmentRef: `mat:${COURSE_ID}:888001:4445556:${uuid}`,
			virusScanUnavailable: true,
		});
		expect(course.materials[0]?.resources[1]).toMatchObject({
			kind: "external_link",
			url: "https://docs.google.com/presentation/d/abc",
		});
		expect(course.tests.find((t) => t.examinationId === "111001")?.resultViewable).toBe(false);
		expect(course.tests.find((t) => t.examinationId === "111002")?.resultViewable).toBe(true);
	});

	it("parses takeresult when header details sit outside question blocks, strips PII, and rejects unexpected HTML structures or non-2xx statuses", async () => {
		const uuid = "abcdefab-1234-4567-89ab-1234567890ef";
		const reportHtml = `
		<html><head><title>課題提出</title></head><body>
		<h1 class="contents-title-txt">課題提出</h1>
		<dl>
			<div class="contents-detail contents-vertical"><dt class="contents-header">タイトル</dt><dd class="contents-input-area">第1回課題</dd></div>
			<div class="contents-detail contents-vertical">
				<dt class="contents-header">内容</dt>
				<dd class="contents-input-area">
					<script>new QuillUtil('bodyEditor', true).setJsonData("{\\"ops\\":[{\\"insert\\":\\"問題文\\"},{\\"insert\\":\\"\\\\n\\"}]}", 'reference');</script>
					<div id="bodyEditor"></div>
				</dd>
			</div>
			<div class="contents-detail contents-vertical">
				<dt class="contents-header">添付ファイル</dt>
				<dd class="contents-input-area">
					<div>
						<div class="link-txt downloadFile">problem.pdf</div>
						<div class="fileName">problem.pdf</div>
						<div class="objectName">2026/12/01/10/${uuid}</div>
						<div class="scanStatus">1</div>
					</div>
				</dd>
			</div>
		</dl>
		<form id="reportSubmissionForm" method="post" action="/lms/course/report/submission">
			<input type="hidden" name="_csrf" value="SECRET_CSRF_TOKEN" />
			<input type="hidden" name="_cid" value="SECRET_CID" />
			<input type="hidden" name="personalId" value="SECRET_STUDENT_ID_999" />
		</form>
		</body></html>`;

		const report = parseReportHtml(reportHtml, COURSE_ID, "654321");
		const serializedReport = JSON.stringify(report);
		expect(serializedReport).not.toContain("SECRET_CSRF_TOKEN");
		expect(serializedReport).not.toContain("SECRET_CID");
		expect(serializedReport).not.toContain("SECRET_STUDENT_ID_999");
		expect(report.attachments[0]?.attachmentRef).toBe(`rep:${COURSE_ID}:654321:${uuid}`);

		// Real UTOL takeresult structure: header contents-detail rows live OUTSIDE question .block elements
		const testResultHtml = `
		<html><head><title>テスト 解答結果確認</title></head><body>
		<form id="examinationTakeResultForm">
			<div class="contents-detail"><div class="contents-header">タイトル</div><div class="contents-input-area">小テスト2（全体タイトル）</div></div>
			<div class="contents-detail"><div class="contents-header">学生証番号/(ユーザID)</div><div class="contents-input-area">03-999999 / SECRET_USER</div></div>
			<div class="contents-detail"><div class="contents-header">ステータス</div><div class="contents-input-area">提出済み</div></div>
			<div class="contents-detail"><div class="contents-header">解答日時</div><div class="contents-input-area">2026/12/10 10:00</div></div>
			<div class="block">
				<div class="block-title-txt questionNo">第1問</div>
				<span class="scoreItem">10 / 10</span>
				<div class="contents-detail contents-vertical"><div class="contents-header">タイトル</div><div class="contents-input-area">設問1タイトル</div></div>
				<div class="contents-detail contents-vertical">
					<div class="contents-header">問題文</div>
					<div class="contents-input-area">
						<script>new QuillUtil('examinationTextBodyEditor_1_1', true).setJsonData("{\\"ops\\":[{\\"insert\\":\\"1+1=?\\"},{\\"insert\\":\\"\\\\n\\"}]}");</script>
						<div id="examinationTextBodyEditor_1_1"></div>
					</div>
				</div>
				<div class="contents-detail contents-vertical">
					<div class="contents-header">解答内容</div>
					<div class="contents-input-area"><div class="contents-question-answer">2</div></div>
				</div>
			</div>
		</form>
		</body></html>`;

		const testResult = parseTestResultHtml(testResultHtml, COURSE_ID, "111002");
		const serializedTest = JSON.stringify(testResult);
		expect(serializedTest).not.toContain("03-999999");
		expect(serializedTest).not.toContain("SECRET_USER");
		expect(testResult.title).toBe("小テスト2（全体タイトル）");
		expect(testResult.status).toBe("提出済み");
		expect(testResult.submittedAt).toBe("2026/12/10 10:00");
		expect(testResult.questions[0]).toMatchObject({
			questionNumber: "第1問",
			title: "設問1タイトル",
			promptMarkdown: "1+1=?",
			submittedAnswer: "2",
			score: "10 / 10",
		});

		expect(() => parseTimetableHtml("<html><head><title>SystemError</title></head><body class='system-error-body'></body></html>")).toThrowError(UtolError);
		expect(() => parseTimetableHtml("<html><body><div>broken page</div></body></html>")).toThrowError(UtolError);
		expect(() => parseTasksHtml("<html><body><div>broken page</div></body></html>")).toThrowError(UtolError);
		expect(() => parseCourseHtml("<html><body><div>broken page</div></body></html>", COURSE_ID)).toThrowError(UtolError);
		expect(() => parseAnnouncementFragmentHtml("infoOpenError1", COURSE_ID, "1")).toThrowError(UtolError);

		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "utol-http-status-"));
		try {
			const fetcher404: UtolFetcher = {
				getStatus: async () => ({ mode: "bridge", bridgeConnected: true }),
				fetchText: async () => ({
					status: 404,
					url: "https://utol.ecc.u-tokyo.ac.jp/lms/task",
					redirected: false,
					contentType: "text/html",
					bodyText: "Not Found",
				}),
				fetchBinary: async () => {
					throw new Error("unused");
				},
				getCourseMemos: async () => ({}),
			};
			const svc404 = new UtolService(fetcher404, { configDir: tmpDir, minRequestIntervalMs: 0 });
			await expect(svc404.listTasks()).rejects.toMatchObject({ code: "NOT_FOUND" });
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
