import type { AnnouncementDetailParseResult } from "./parsers/announcement.js";
import type { CourseDetailParseResult, CourseMaterialItem, CourseTestSummary } from "./parsers/course.js";
import type { ReportDetailParseResult } from "./parsers/report.js";
import type { TestResultParseResult } from "./parsers/test-result.js";
import type {
	AttachmentToolResult,
	ListCoursesResult,
	ListTasksResult,
	UtolStatusResponse,
} from "./service.js";

export function formatStatusMarkdown(res: UtolStatusResponse): string {
	const lines = [
		"# UTOL AI Bridge 状態",
		`- **接続モード**: ${res.fetcher.mode}`,
		`- **Chrome 拡張 Bridge**: ${res.fetcher.bridgeConnected ? "接続済み" : "未接続"}`,
		`- **UTOL ログイン**: ${res.authenticated ? "有効" : "未認証 / 要ログイン"}`,
		`- **Remote MCP 公開**: ${res.remoteEnabled ? "ON" : "OFF"}`,
	];
	if (res.fetcher.extensionVersion) {
		lines.push(`- **拡張バージョン**: ${res.fetcher.extensionVersion}`);
	}
	if (res.authNote) {
		lines.push(`- **補足**: ${res.authNote}`);
	}
	return lines.join("\n");
}

export function formatCoursesMarkdown(res: ListCoursesResult): string {
	const lines = [`# 履修コース一覧 (${res.courses.length} 件)`];
	if (res.year || res.termCode) {
		lines.push(`対象: ${res.year ?? ""} ${res.termCode ?? ""}`.trim());
	}
	if (res.importantNoticeMarkdown) {
		lines.push("", "## 重要なお知らせ（時間割掲載）", res.importantNoticeMarkdown);
	}
	lines.push("");
	for (const c of res.courses) {
		const slots = c.isIntensive
			? "集中講義等"
			: c.schedules.map((s) => `${s.dayLabel}${s.period}限`).join(", ") || "時間割外";
		const inst = c.instructors.length > 0 ? ` / ${c.instructors.join(", ")}` : "";
		lines.push(`- **${c.title || c.courseId}** (\`${c.courseId}\`) — ${slots}${inst}`);
		if (c.notices.length > 0) {
			lines.push(`  - 連絡: ${c.notices.join(" / ")}`);
		}
		if (c.memo) {
			lines.push(`  - メモ: ${c.memo}`);
		}
	}
	return lines.join("\n");
}

export function formatTasksMarkdown(res: ListTasksResult): string {
	const lines = [`# 課題・テスト一覧 (${res.tasks.length} / 全 ${res.totalUnfiltered} 件)`];
	if (res.filterWarning) {
		lines.push(`> 警告: UTOL サーバー側フィルタが有効になっている可能性があります (${res.filterWarning})`);
	}
	lines.push("");
	for (const t of res.tasks) {
		const due = t.deadlineAt ? `期限: ${t.deadlineAt}` : "期限なし";
		lines.push(
			`- [${t.kindLabel || t.kind}] **${t.title}** (${t.courseTitle} \`${t.courseId}\`, ID: \`${t.contentId}\`) — ${t.statusText} / ${due}`,
		);
	}
	return lines.join("\n");
}

export function formatCourseDetailMarkdown(res: CourseDetailParseResult): string {
	const lines = [`# ${res.title || res.courseId} (\`${res.courseId}\`)`];
	if (res.memo) lines.push(`> メモ: ${res.memo}`);
	if (res.syllabusUrl) lines.push(`- シラバス: ${res.syllabusUrl}`);

	lines.push("", `## お知らせ (${res.announcements.length} 件)`);
	for (const a of res.announcements) {
		lines.push(
			`- **${a.title}** (ID: \`${a.informationId}\`, 期間: ${a.periodStart ?? "?"} 〜 ${a.periodEnd ?? "?"})`,
		);
	}

	lines.push("", `## 課題 / レポート (${res.reports.length} 件)`);
	for (const r of res.reports) {
		lines.push(
			`- **${r.title}** (ID: \`${r.reportId}\`) — ${r.statusText} / 締切: ${r.deadlineAt ?? "?"}`,
		);
	}

	lines.push("", `## 教材 (${res.materials.length} 件)`);
	for (const m of res.materials) {
		lines.push(`- **${m.title}** (ID: \`${m.materialId}\`) — リソース ${m.resources.length} 件`);
	}

	lines.push("", `## テスト (${res.tests.length} 件)`);
	for (const t of res.tests) {
		const tag = t.resultViewable ? "結果閲覧可" : "概要のみ";
		lines.push(`- **${t.title}** (ID: \`${t.examinationId}\`) — ${t.statusText} [${tag}]`);
	}

	return lines.join("\n");
}

export function formatAnnouncementMarkdown(res: AnnouncementDetailParseResult): string {
	const lines = [`# ${res.title || "(無題のお知らせ)"}`];
	lines.push(`- コース: \`${res.courseId}\` / お知らせ ID: \`${res.informationId}\``);
	if (res.postedAt) lines.push(`- 掲示日: ${res.postedAt}`);
	if (res.author) lines.push(`- 発信者: ${res.author}`);
	lines.push("", res.bodyMarkdown || "(本文なし)");
	return lines.join("\n");
}

export function formatReportMarkdown(
	res: ReportDetailParseResult & { statusText?: string },
): string {
	const lines = [`# ${res.title || "(無題の課題)"}`];
	lines.push(`- コース: \`${res.courseId}\` / 課題 ID: \`${res.reportId}\``);
	if (res.statusText) lines.push(`- 提出状況: ${res.statusText}`);
	if (res.submissionPeriod) lines.push(`- 提出期間: ${res.submissionPeriod}`);
	if (res.resubmissionDeadline) lines.push(`- 再提出期限: ${res.resubmissionDeadline}`);
	if (res.lateSubmission) lines.push(`- 期間外提出: ${res.lateSubmission}`);
	if (res.aiUsagePolicy) lines.push(`- AI利用範囲: ${res.aiUsagePolicy}`);
	lines.push("", "## 内容", res.bodyMarkdown || "(本文なし)");
	if (res.attachments.length > 0) {
		lines.push("", "## 添付ファイル");
		for (const a of res.attachments) {
			const warn = a.virusScanUnavailable ? " [ウイルスチェック不可]" : "";
			lines.push(`- ${a.fileName} (\`${a.attachmentRef}\`)${warn}`);
		}
	}
	return lines.join("\n");
}

export function formatMaterialMarkdown(res: CourseMaterialItem & { courseId: string }): string {
	const lines = [`# ${res.title || "(無題の教材)"}`];
	lines.push(`- コース: \`${res.courseId}\` / 教材 ID: \`${res.materialId}\``);
	if (res.publicStart || res.publicEnd) {
		lines.push(`- 公開期間: ${res.publicStart ?? "?"} 〜 ${res.publicEnd ?? "?"}`);
	}
	if (res.descriptionMarkdown) {
		lines.push("", "## 説明", res.descriptionMarkdown);
	}
	lines.push("", "## リソース");
	for (const r of res.resources) {
		if (r.kind === "external_link") {
			lines.push(`- [外部リンク] ${r.title}: ${r.url}`);
		} else {
			const warn = r.virusScanUnavailable ? " [ウイルスチェック不可]" : "";
			lines.push(`- [UTOL ファイル] ${r.fileName} (\`${r.attachmentRef}\`)${warn}`);
		}
	}
	return lines.join("\n");
}

export function formatTestMarkdown(res: {
	summary: CourseTestSummary;
	result: TestResultParseResult | null;
	note?: string;
}): string {
	const lines = [`# ${res.summary.title}`];
	lines.push(`- ID: \`${res.summary.examinationId}\` / 状態: ${res.summary.statusText}`);
	if (res.summary.periodStart || res.summary.periodEnd) {
		lines.push(`- 期間: ${res.summary.periodStart ?? "?"} 〜 ${res.summary.periodEnd ?? "?"}`);
	}
	if (res.note) {
		lines.push("", `> ${res.note}`);
	}
	if (res.result) {
		if (res.result.submittedAt) lines.push(`- 解答日時: ${res.result.submittedAt}`);
		for (const q of res.result.questions) {
			lines.push("", `## ${q.questionNumber}${q.title ? `: ${q.title}` : ""}`);
			if (q.score) lines.push(`- 配点/得点: ${q.score}`);
			if (q.promptMarkdown) lines.push("", q.promptMarkdown);
			if (q.submittedAnswer !== undefined) lines.push(`- 解答: ${q.submittedAnswer}`);
			if (q.correctAnswer !== undefined) lines.push(`- 正解: ${q.correctAnswer}`);
			if (q.explanationMarkdown) lines.push(`- 解説: ${q.explanationMarkdown}`);
			if (q.feedback) lines.push(`- フィードバック: ${q.feedback}`);
		}
	}
	return lines.join("\n");
}

export function formatAttachmentMarkdown(res: AttachmentToolResult): string {
	const lines = [
		`# ${res.fileName}`,
		`- **MIME**: ${res.mimeType}`,
		`- **サイズ**: ${res.sizeBytes} bytes (${res.cached ? "キャッシュ" : "新規取得"})`,
		`- **ローカル保存先**: \`${res.localPath}\``,
	];
	if (res.virusScanUnavailable) {
		lines.push("- **注意**: UTOL 上でウイルスチェック不可 (`scanStatus=9`)");
	}
	if (res.pdfMeta) {
		lines.push(
			`- **PDF ページ**: ${res.pdfMeta.pageStart}〜${res.pdfMeta.pageEnd} / 全 ${res.pdfMeta.totalPages} ページ`,
		);
		if (res.pdfMeta.nextPageStart) {
			lines.push(`- **次のページ**: \`pageStart: ${res.pdfMeta.nextPageStart}\` で続きを取得できます`);
		}
	}
	for (const w of res.warnings) {
		lines.push(`- 警告: ${w}`);
	}
	if (res.textContent !== undefined) {
		lines.push("", res.textContent);
	}
	return lines.join("\n");
}
