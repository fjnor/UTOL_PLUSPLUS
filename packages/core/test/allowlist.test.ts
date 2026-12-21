import { describe, expect, it } from "vitest";
import * as extGuard from "../../../extension/allowlist-guard.js";
import {
	assertAllowlistedUtolGetUrl,
	assertSafeSinglePathSegment,
	buildAllowlistedOperationUrl,
	makeSafeDownloadSegment,
	UTOL_ORIGIN,
	UtolError,
} from "../src/index.js";

describe("2-stage allowlist & URL construction (core + extension parity)", () => {
	it("builds and validates all 9 allowlisted GET operations identically in core and extension/allowlist-guard.js", () => {
		const validCourseId = "2026_0340_FEN-EE2c08L1_01";
		const validObjectName = "2026/12/01/10/12345678-1234-4234-8234-1234567890ab";

		const validOps = [
			{ op: "getTimetable", params: { risyunen: "2026", kikanCd: "0C" } },
			{ op: "getTasks", params: {} },
			{ op: "getCourse", params: { idnumber: validCourseId } },
			{ op: "getAnnouncement", params: { idnumber: validCourseId, informationId: "123456" } },
			{ op: "getReport", params: { idnumber: validCourseId, reportId: "654321" } },
			{ op: "getTestResult", params: { idnumber: validCourseId, examinationId: "999888" } },
			{
				op: "makeTempFile",
				params: {
					fileName: "第1回 講義資料.pdf",
					objectName: validObjectName,
					id: "7778889",
					idnumber: validCourseId,
				},
			},
			{
				op: "downloadMaterialFile",
				params: {
					fileName: "第1回 講義資料 #1.pdf",
					fileId: "AbCdEfGhIj1234567890",
					idnumber: validCourseId,
					resourceId: "7778889",
					contentId: "111222",
					endDate: "2026/12/31 23:59",
				},
			},
			{
				op: "downloadReportAttachment",
				params: {
					reportId: "654321",
					idnumber: validCourseId,
					downloadFileName: "課題問題.pdf",
					objectName: validObjectName,
				},
			},
		] as const;

		for (const op of validOps) {
			const coreRes = buildAllowlistedOperationUrl(op);
			const extRes = extGuard.buildOperationRequest(op);
			expect(extRes.url).toBe(coreRes.url);
			expect(extRes.redirect).toBe(coreRes.redirect);
			expect(extRes.binary).toBe(coreRes.binary);
		}
	});

	it("sanitizes path traversal filenames identically across core and extension", () => {
		const validCourseId = "2026_0340_FEN-EE2c08L1_01";
		const validObjectName = "2026/12/01/10/12345678-1234-4234-8234-1234567890ab";

		const coreBuilt = buildAllowlistedOperationUrl({
			op: "downloadReportAttachment",
			params: {
				reportId: "654321",
				idnumber: validCourseId,
				downloadFileName: "../../alldelete/12345?foo=bar#baz;x",
				objectName: validObjectName,
			},
		});
		const extBuilt = extGuard.buildOperationRequest({
			op: "downloadReportAttachment",
			params: {
				reportId: "654321",
				idnumber: validCourseId,
				downloadFileName: "../../alldelete/12345?foo=bar#baz;x",
				objectName: validObjectName,
			},
		});
		expect(extBuilt.url).toBe(coreBuilt.url);

		const u = new URL(coreBuilt.url);
		expect(u.pathname.startsWith("/lms/course/report/submission_download/")).toBe(true);
		expect(u.pathname).not.toContain("/alldelete/");
		expect(makeSafeDownloadSegment("..")).toBe("file");
		expect(extGuard.makeSafeDownloadSegment("..")).toBe("file");
		expect(makeSafeDownloadSegment(".")).toBe("file");
		expect(makeSafeDownloadSegment("..%2f..%2falldelete%2f1")).not.toContain("%2f");

		const longName = `${"あ".repeat(260)}.pdf`;
		expect(
			buildAllowlistedOperationUrl({
				op: "makeTempFile",
				params: {
					fileName: longName,
					objectName: validObjectName,
					id: "7778889",
					idnumber: validCourseId,
				},
			}).url,
		).toContain("/lms/course/make/tempfile?");
	});

	it("blocks dangerous endpoints, HTTP methods, traversal encodings, and query injections in both core and extension", () => {
		const blockedUrls = [
			`${UTOL_ORIGIN}/lms/course/alldelete/2026_0340_FEN-EE2c08L1_01`,
			`${UTOL_ORIGIN}/lms/course/examination/taketop?idnumber=2026_0340_FEN-EE2c08L1_01&examinationId=12345`,
			`${UTOL_ORIGIN}/lms/course/surveys/take?idnumber=2026_0340_FEN-EE2c08L1_01&surveyId=12345`,
			`${UTOL_ORIGIN}/lms/timetable/log?idnumber=2026_0340_FEN-EE2c08L1_01`,
			`${UTOL_ORIGIN}/updateinfo/transition?idnumber=2026_0340_FEN-EE2c08L1_01`,
			`${UTOL_ORIGIN}/lms/material`,
			`${UTOL_ORIGIN}/lms/course/material/setfiledown/../../alldelete/123?fileName=a&fileId=AbCdEfGhIj1234567890&idnumber=2026_0340_FEN-EE2c08L1_01&resourceId=1&screen=1&contentId=2&endDate=`,
			`${UTOL_ORIGIN}/lms/course/report/submission_download/%2e%2e?reportId=1&idnumber=2026_0340_FEN-EE2c08L1_01&downloadFileName=a&objectName=2026/12/01/10/12345678-1234-4234-8234-1234567890ab&downloadMode=`,
			`${UTOL_ORIGIN}/lms/course/report/submission_download/%ZZ?reportId=1&idnumber=2026_0340_FEN-EE2c08L1_01&downloadFileName=a&objectName=2026/12/01/10/12345678-1234-4234-8234-1234567890ab&downloadMode=`,
			`${UTOL_ORIGIN}/lms/course;jsessionid=ABC?idnumber=2026_0340_FEN-EE2c08L1_01`,
			`${UTOL_ORIGIN}/lms//course?idnumber=2026_0340_FEN-EE2c08L1_01`,
			`${UTOL_ORIGIN}/lms/course/?idnumber=2026_0340_FEN-EE2c08L1_01`,
			`${UTOL_ORIGIN}/lms/course?idnumber=2026_0340_FEN-EE2c08L1_01&extra=1`,
			`${UTOL_ORIGIN}/lms/course?idnumber=2026_0340_FEN-EE2c08L1_01&idnumber=2026_0340_FEN-EE2c08L1_01`,
			`${UTOL_ORIGIN}/lms/task?foo=bar`,
			`https://evil.example/lms/timetable`,
			`http://utol.ecc.u-tokyo.ac.jp/lms/timetable`,
		];

		for (const url of blockedUrls) {
			expect(() => assertAllowlistedUtolGetUrl(url, "GET")).toThrowError(UtolError);
			expect(() => extGuard.assertAllowlistedUtolGetUrl(url, "GET")).toThrowError(
				extGuard.BridgeGuardError,
			);
		}

		expect(() =>
			assertAllowlistedUtolGetUrl(
				`${UTOL_ORIGIN}/lms/course/report/submission?idnumber=2026_0340_FEN-EE2c08L1_01&reportId=123`,
				"POST",
			),
		).toThrowError(UtolError);
		expect(() =>
			extGuard.assertAllowlistedUtolGetUrl(
				`${UTOL_ORIGIN}/lms/course/report/submission?idnumber=2026_0340_FEN-EE2c08L1_01&reportId=123`,
				"POST",
			),
		).toThrowError(extGuard.BridgeGuardError);

		expect(() => assertSafeSinglePathSegment("..")).toThrowError(UtolError);
		expect(() => extGuard.assertSafeSinglePathSegment("..")).toThrowError(extGuard.BridgeGuardError);
		expect(() => assertSafeSinglePathSegment("a/b")).toThrowError(UtolError);
		expect(() => assertSafeSinglePathSegment("a%2fb")).toThrowError(UtolError);

		// Stage 1 invalid/unknown operation payloads rejected identically in both core and extension
		const invalidOps = [
			{ op: "getCourse", params: { idnumber: "bad&inject=1" } },
			{ op: "getCourse", params: { idnumber: "2026_0340_FEN-EE2c08L1_01", extra: "1" } },
			{ op: "getTasks", params: { unexpected: "x" } },
			{
				op: "makeTempFile",
				params: {
					fileName: "a.pdf",
					objectName: "not-a-valid-object-name",
					id: "123",
					idnumber: "2026_0340_FEN-EE2c08L1_01",
				},
			},
			{
				op: "downloadMaterialFile",
				params: {
					fileName: "a.pdf",
					fileId: "too-short",
					idnumber: "2026_0340_FEN-EE2c08L1_01",
					resourceId: "1",
					contentId: "2",
					endDate: "",
				},
			},
			{ op: "submitReport", params: {} },
		];

		for (const invalidOp of invalidOps) {
			expect(() =>
				buildAllowlistedOperationUrl(invalidOp as Parameters<typeof buildAllowlistedOperationUrl>[0]),
			).toThrowError(UtolError);
			expect(() => extGuard.buildOperationRequest(invalidOp)).toThrowError(
				extGuard.BridgeGuardError,
			);
		}
	});
});
