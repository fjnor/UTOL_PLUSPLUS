import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";
import { UtolError } from "./errors.js";
import {
	COURSE_ID_RE,
	NUMERIC_ID_RE,
	OBJECT_NAME_RE,
	OBJECT_UUID_RE,
} from "./operations.js";

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const MAX_OFFICE_UNZIPPED_BYTES = 20 * 1024 * 1024;
export const MAX_OFFICE_ENTRIES = 300;
export const DEFAULT_PDF_CHUNK_CHARS = 15_000;
export const DEFAULT_TEXT_CHUNK_CHARS = 50_000;
export const MAX_MCP_IMAGE_BYTES = 5 * 1024 * 1024;

export type ParsedAttachmentRef =
	| {
			kind: "material";
			courseId: string;
			materialId: string;
			resourceId: string;
			objectUuid: string;
	  }
	| {
			kind: "report";
			courseId: string;
			reportId: string;
			objectUuid: string;
	  };

export function parseAttachmentRef(ref: string): ParsedAttachmentRef {
	const parts = ref.trim().split(":");
	if (parts[0] === "mat" && parts.length === 5) {
		const [, courseId, materialId, resourceId, objectUuid] = parts;
		if (
			courseId &&
			materialId &&
			resourceId &&
			objectUuid &&
			COURSE_ID_RE.test(courseId) &&
			NUMERIC_ID_RE.test(materialId) &&
			NUMERIC_ID_RE.test(resourceId) &&
			OBJECT_UUID_RE.test(objectUuid)
		) {
			return {
				kind: "material",
				courseId,
				materialId,
				resourceId,
				objectUuid: objectUuid.toLowerCase(),
			};
		}
	}

	if (parts[0] === "rep" && parts.length === 4) {
		const [, courseId, reportId, objectUuid] = parts;
		if (
			courseId &&
			reportId &&
			objectUuid &&
			COURSE_ID_RE.test(courseId) &&
			NUMERIC_ID_RE.test(reportId) &&
			OBJECT_UUID_RE.test(objectUuid)
		) {
			return {
				kind: "report",
				courseId,
				reportId,
				objectUuid: objectUuid.toLowerCase(),
			};
		}
	}

	throw new UtolError("NOT_FOUND", "Invalid attachmentRef format");
}

export function extractUuidFromObjectName(objectName: string): string | undefined {
	const match = objectName.match(OBJECT_NAME_RE);
	return match?.[1]?.toLowerCase();
}

export function decodeContentDispositionFilename(headerValue?: string): string | undefined {
	if (!headerValue) return undefined;
	const starMatch = headerValue.match(/filename\*\s*=\s*([^;]+)/i);
	if (starMatch?.[1]) {
		const rawVal = starMatch[1].trim().replace(/^"(.*)"$/, "$1");
		const parts = rawVal.split("'");
		const encoded = parts.length >= 3 ? parts.slice(2).join("'") : rawVal;
		try {
			return decodeURIComponent(encoded);
		} catch {
			// ignore malformed encoding
		}
	}
	const plainMatch = headerValue.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i);
	const plain = plainMatch?.[1] ?? plainMatch?.[2];
	if (plain) {
		try {
			return decodeURIComponent(plain.trim());
		} catch {
			return plain.trim();
		}
	}
	return undefined;
}

export function hasAttachmentDisposition(headerValue?: string): boolean {
	if (!headerValue) return false;
	return /^\s*attachment\b/i.test(headerValue);
}

export function sanitizeCacheBasename(fileName: string): string {
	const base = path.posix.basename(fileName.replace(/\\/g, "/"));
	const cleaned = base
		.replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_")
		.replace(/^\.+$/, "file")
		.trim();
	return (cleaned || "file").slice(0, 140);
}

export function computeAttachmentCachePath(
	cacheRootDir: string,
	courseId: string,
	objectName: string,
	fileName: string,
): string {
	if (!COURSE_ID_RE.test(courseId)) {
		throw new UtolError("FORBIDDEN_ACTION", "Invalid courseId for cache path");
	}
	const hash = crypto.createHash("sha256").update(objectName).digest("hex").slice(0, 16);
	const safeName = sanitizeCacheBasename(fileName);
	return path.join(cacheRootDir, "attachments", courseId, `${hash}_${safeName}`);
}

export function detectMimeFromMagicBytes(data: Uint8Array, fileName: string): string {
	if (data.length >= 5) {
		const head = Buffer.from(data.subarray(0, 5)).toString("ascii");
		if (head === "%PDF-") return "application/pdf";
	}
	if (
		data.length >= 8 &&
		data[0] === 0x89 &&
		data[1] === 0x50 &&
		data[2] === 0x4e &&
		data[3] === 0x47
	) {
		return "image/png";
	}
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
		return "image/jpeg";
	}
	if (data.length >= 6) {
		const gifHead = Buffer.from(data.subarray(0, 6)).toString("ascii");
		if (gifHead === "GIF87a" || gifHead === "GIF89a") return "image/gif";
	}
	if (
		data.length >= 12 &&
		Buffer.from(data.subarray(0, 4)).toString("ascii") === "RIFF" &&
		Buffer.from(data.subarray(8, 12)).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}

	const ext = path.extname(fileName).toLowerCase();
	if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04) {
		if (ext === ".docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
		if (ext === ".pptx") return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
		if (ext === ".xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
		return "application/zip";
	}

	if (isLikelyUtf8Text(data)) {
		if (ext === ".csv") return "text/csv";
		if (ext === ".json") return "application/json";
		if (ext === ".md") return "text/markdown";
		return "text/plain";
	}

	return "application/octet-stream";
}

function isLikelyUtf8Text(data: Uint8Array): boolean {
	if (data.length === 0) return false;
	const sample = data.subarray(0, Math.min(data.length, 4096));
	for (let i = 0; i < sample.length; i++) {
		const b = sample[i] ?? 0;
		if (b === 0) return false;
	}
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(sample);
		return true;
	} catch {
		return false;
	}
}

export async function writeAttachmentCacheAtomic(
	targetPath: string,
	data: Uint8Array,
): Promise<void> {
	const dir = path.dirname(targetPath);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
	await fs.writeFile(tmpPath, data, { mode: 0o600 });
	await fs.rename(tmpPath, targetPath);
}

export interface PdfExtractionResult {
	totalPages: number;
	pageStart: number;
	pageEnd: number;
	text: string;
	truncated: boolean;
	nextPageStart?: number;
	likelyScannedPdf: boolean;
}

export async function extractPdfPages(
	data: Uint8Array,
	options?: { pageStart?: number; pageEnd?: number; maxChars?: number },
): Promise<PdfExtractionResult> {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const docTask = pdfjs.getDocument({
		data: new Uint8Array(data),
		useWorkerFetch: false,
		isEvalSupported: false,
		verbosity: 0,
	});
	const doc = await docTask.promise;

	try {
		const totalPages = doc.numPages;
		if (totalPages === 0) {
			return {
				totalPages: 0,
				pageStart: 1,
				pageEnd: 0,
				text: "",
				truncated: false,
				likelyScannedPdf: true,
			};
		}

		const start = Math.max(1, Math.min(options?.pageStart ?? 1, totalPages));
		const requestedEnd = options?.pageEnd ?? totalPages;
		const endCap = Math.max(start, Math.min(requestedEnd, totalPages));
		const maxChars = options?.maxChars ?? DEFAULT_PDF_CHUNK_CHARS;

		const chunks: string[] = [];
		let totalChars = 0;
		let actualEnd = start - 1;
		let truncated = false;

		for (let pageNo = start; pageNo <= endCap; pageNo++) {
			const page = await doc.getPage(pageNo);
			const content = await page.getTextContent();
			const pageText = content.items
				.map((item) => ("str" in item ? item.str : ""))
				.join(" ")
				.replace(/\s+/g, " ")
				.trim();

			const formatted = `--- Page ${pageNo} / ${totalPages} ---\n${pageText}`;
			if (pageNo > start && totalChars + formatted.length > maxChars) {
				truncated = true;
				break;
			}
			chunks.push(formatted);
			totalChars += formatted.length;
			actualEnd = pageNo;

			if (totalChars >= maxChars && pageNo < totalPages) {
				truncated = true;
				break;
			}
		}

		const joined = chunks.join("\n\n");
		const pagesRead = Math.max(1, actualEnd - start + 1);
		const rawTextOnlyLen = joined.replace(/--- Page \d+ \/ \d+ ---/g, "").trim().length;
		const likelyScannedPdf = totalPages > 0 && rawTextOnlyLen / pagesRead < 20;

		const nextPageStart = actualEnd < totalPages ? actualEnd + 1 : undefined;
		if (actualEnd < endCap) truncated = true;

		return {
			totalPages,
			pageStart: start,
			pageEnd: actualEnd,
			text: joined.slice(0, maxChars + 2000),
			truncated,
			...(nextPageStart ? { nextPageStart } : {}),
			likelyScannedPdf,
		};
	} finally {
		await doc.destroy();
	}
}

function stripXmlTags(xml: string): string {
	return xml
		.replace(/<\/(?:w:p|a:p|w:tr|text:p|p)>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function extractOfficeXmlText(
	data: Uint8Array,
	mimeType: string,
	maxChars = DEFAULT_TEXT_CHUNK_CHARS,
	limits?: { maxUnzippedBytes?: number; maxEntries?: number },
): { text: string; truncated: boolean } | undefined {
	const maxUnzippedBytes = limits?.maxUnzippedBytes ?? MAX_OFFICE_UNZIPPED_BYTES;
	const maxEntries = limits?.maxEntries ?? MAX_OFFICE_ENTRIES;
	const isWord = mimeType.includes("wordprocessingml");
	const isPpt = mimeType.includes("presentationml");
	if (!isWord && !isPpt) return undefined;

	const extracted = new Map<string, string>();
	let entryCount = 0;
	let totalInflatedBytes = 0;
	let abortedError: Error | undefined;

	const isTargetEntry = (name: string) =>
		(isWord && name === "word/document.xml") ||
		(isPpt && /^ppt\/slides\/slide\d+\.xml$/.test(name));

	try {
		const unzipper = new Unzip();
		unzipper.register(UnzipPassThrough);
		unzipper.register(UnzipInflate);

		unzipper.onfile = (file) => {
			if (abortedError) return;
			entryCount += 1;
			if (entryCount > maxEntries) {
				abortedError = new UtolError(
					"FILE_TOO_LARGE",
					`Office archive exceeded maximum entry limit (${maxEntries})`,
				);
				return;
			}
			if (!isTargetEntry(file.name)) {
				return;
			}
			if (file.originalSize !== undefined && file.originalSize > maxUnzippedBytes) {
				abortedError = new UtolError(
					"FILE_TOO_LARGE",
					`Office XML entry exceeds uncompressed size limit (${maxUnzippedBytes} bytes)`,
				);
				return;
			}

			const chunks: Buffer[] = [];
			file.ondata = (err, chunk, final) => {
				if (abortedError) {
					file.terminate();
					return;
				}
				if (err) {
					abortedError = err;
					file.terminate();
					return;
				}
				totalInflatedBytes += chunk.byteLength;
				if (totalInflatedBytes > maxUnzippedBytes) {
					abortedError = new UtolError(
						"FILE_TOO_LARGE",
						`Office archive uncompressed size exceeded ${maxUnzippedBytes} bytes`,
					);
					file.terminate();
					return;
				}
				chunks.push(Buffer.from(chunk));
				if (final) {
					extracted.set(file.name, stripXmlTags(Buffer.concat(chunks).toString("utf8")));
				}
			};
			file.start();
		};

		const sliceBytes = 4 * 1024;
		for (let offset = 0; offset < data.byteLength; offset += sliceBytes) {
			if (abortedError) break;
			const end = Math.min(offset + sliceBytes, data.byteLength);
			unzipper.push(data.subarray(offset, end), end === data.byteLength);
			if (abortedError) break;
		}
		if (data.byteLength === 0) {
			unzipper.push(new Uint8Array(0), true);
		}
		if (abortedError) throw abortedError;

		const parts: string[] = [];
		if (isWord) {
			const docText = extracted.get("word/document.xml");
			if (docText) parts.push(docText);
		} else if (isPpt) {
			const slideNames = [...extracted.keys()].sort((a, b) => {
				const na = Number(a.match(/slide(\d+)\.xml$/)?.[1] ?? 0);
				const nb = Number(b.match(/slide(\d+)\.xml$/)?.[1] ?? 0);
				return na - nb;
			});
			for (const name of slideNames) {
				const text = extracted.get(name);
				if (!text) continue;
				const slideNo = name.match(/slide(\d+)\.xml$/)?.[1] ?? "?";
				parts.push(`--- Slide ${slideNo} ---\n${text}`);
			}
		}

		if (parts.length === 0) return undefined;
		const full = parts.join("\n\n");
		const truncated = full.length > maxChars;
		return {
			text: truncated ? full.slice(0, maxChars) : full,
			truncated,
		};
	} catch (err) {
		if (err instanceof UtolError) throw err;
		return undefined;
	}
}
