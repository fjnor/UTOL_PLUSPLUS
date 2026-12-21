import { z } from "zod";

export const UTOL_ORIGIN = "https://utol.ecc.u-tokyo.ac.jp";

export const COURSE_ID_RE = /^\d{4}_[0-9A-Z]+_[0-9A-Za-z-]+_\d{2}$/;
export const NUMERIC_ID_RE = /^\d{1,10}$/;
export const YEAR_RE = /^\d{4}$/;
export const KIKAN_CD_RE = /^(0[A-E])?$/;
export const OBJECT_NAME_RE =
	/^\d{4}\/\d{2}\/\d{2}\/\d{2}\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
export const OBJECT_UUID_RE =
	/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const TEMP_FILE_ID_RE = /^[0-9A-Za-z]{20}$/;
export const SAFE_QUERY_TEXT_RE = /^[^\x00-\x1f\x7f]{0,512}$/;
export const NONEMPTY_QUERY_TEXT_RE = /^[^\x00-\x1f\x7f]{1,512}$/;
export const END_DATE_RE = /^[^\x00-\x1f\x7f]{0,64}$/;

export const courseIdSchema = z.string().regex(COURSE_ID_RE, "Invalid courseId (idnumber)");
export const numericIdSchema = z.string().regex(NUMERIC_ID_RE, "Invalid numeric ID");
export const objectNameSchema = z.string().regex(OBJECT_NAME_RE, "Invalid objectName");
export const tempFileIdSchema = z.string().regex(TEMP_FILE_ID_RE, "Invalid temporary fileId");

export const BridgeOperationSchema = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("getTimetable"),
		params: z
			.object({
				risyunen: z.string().regex(YEAR_RE).optional(),
				kikanCd: z.string().regex(KIKAN_CD_RE).optional(),
			})
			.strict()
			.default({}),
	}),
	z.object({
		op: z.literal("getTasks"),
		params: z.object({}).strict().default({}),
	}),
	z.object({
		op: z.literal("getCourse"),
		params: z.object({ idnumber: courseIdSchema }).strict(),
	}),
	z.object({
		op: z.literal("getAnnouncement"),
		params: z
			.object({
				idnumber: courseIdSchema,
				informationId: numericIdSchema,
			})
			.strict(),
	}),
	z.object({
		op: z.literal("getReport"),
		params: z
			.object({
				idnumber: courseIdSchema,
				reportId: numericIdSchema,
			})
			.strict(),
	}),
	z.object({
		op: z.literal("getTestResult"),
		params: z
			.object({
				idnumber: courseIdSchema,
				examinationId: numericIdSchema,
			})
			.strict(),
	}),
	z.object({
		op: z.literal("makeTempFile"),
		params: z
			.object({
				fileName: z.string().regex(NONEMPTY_QUERY_TEXT_RE),
				objectName: objectNameSchema,
				id: numericIdSchema,
				idnumber: courseIdSchema,
			})
			.strict(),
	}),
	z.object({
		op: z.literal("downloadMaterialFile"),
		params: z
			.object({
				fileName: z.string().regex(NONEMPTY_QUERY_TEXT_RE),
				fileId: tempFileIdSchema,
				idnumber: courseIdSchema,
				resourceId: numericIdSchema,
				contentId: numericIdSchema,
				endDate: z.string().regex(END_DATE_RE),
			})
			.strict(),
	}),
	z.object({
		op: z.literal("downloadReportAttachment"),
		params: z
			.object({
				reportId: numericIdSchema,
				idnumber: courseIdSchema,
				downloadFileName: z.string().regex(NONEMPTY_QUERY_TEXT_RE),
				objectName: objectNameSchema,
			})
			.strict(),
	}),
	z.object({
		op: z.literal("probeAuthTimetable"),
		params: z.object({}).strict().default({}),
	}),
	z.object({
		op: z.literal("getCourseMemos"),
		params: z
			.object({
				courseIds: z.array(courseIdSchema).max(200),
			})
			.strict(),
	}),
]);

export type BridgeOperation = z.infer<typeof BridgeOperationSchema>;
export type UtolHttpOperation = Exclude<BridgeOperation, { op: "getCourseMemos" }>;

export interface BuiltOperationRequest {
	op: UtolHttpOperation["op"];
	method: "GET";
	url: string;
	redirect: "manual" | "follow";
	binary: boolean;
}
