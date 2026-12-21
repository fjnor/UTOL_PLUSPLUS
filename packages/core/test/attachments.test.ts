import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
	decodeContentDispositionFilename,
	detectMimeFromMagicBytes,
	extractOfficeXmlText,
	extractPdfPages,
	hasAttachmentDisposition,
	parseAttachmentRef,
	sanitizeCacheBasename,
	UtolError,
} from "../src/index.js";

function buildMinimalPdf(pageTexts: string[]): Uint8Array {
	const objects: string[] = [];
	const pageObjNums: number[] = [];

	objects.push("<< /Type /Catalog /Pages 2 0 R >>");
	objects.push("");
	objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

	for (const txt of pageTexts) {
		const pageNum = objects.length + 1;
		const contentNum = pageNum + 1;
		pageObjNums.push(pageNum);
		const safeTxt = txt.replace(/[()\\]/g, "\\$&");
		const streamBody = txt ? `BT /F1 12 Tf 72 720 Td (${safeTxt}) Tj ET` : "";
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>`,
		);
		objects.push(`<< /Length ${Buffer.byteLength(streamBody, "ascii")} >>\nstream\n${streamBody}\nendstream`);
	}

	objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjNums.length} >>`;

	let pdf = "%PDF-1.4\n";
	const offsets: number[] = [0];
	for (let i = 0; i < objects.length; i++) {
		offsets.push(Buffer.byteLength(pdf, "ascii"));
		pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
	}
	const xrefPos = Buffer.byteLength(pdf, "ascii");
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= objects.length; i++) {
		pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	return Buffer.from(pdf, "ascii");
}

describe("Attachments, PDF extraction, Office zip-bomb defense, and cache safety", () => {
	it("extracts paginated text from real PDF via pdfjs-dist and detects scanned PDFs", async () => {
		const pdfBytes = buildMinimalPdf([
			"First page UTOL assignment instructions with plenty of text.",
			"Second page UTOL reference details with plenty of text.",
		]);
		expect(detectMimeFromMagicBytes(pdfBytes, "test.pdf")).toBe("application/pdf");

		const p1 = await extractPdfPages(pdfBytes, { pageStart: 1, pageEnd: 1 });
		expect(p1.totalPages).toBe(2);
		expect(p1.pageStart).toBe(1);
		expect(p1.pageEnd).toBe(1);
		expect(p1.nextPageStart).toBe(2);
		expect(p1.likelyScannedPdf).toBe(false);
		expect(p1.text).toContain("First page UTOL assignment");

		const p2 = await extractPdfPages(pdfBytes, { pageStart: 2, pageEnd: 2 });
		expect(p2.pageEnd).toBe(2);
		expect(p2.nextPageStart).toBeUndefined();
		expect(p2.text).toContain("Second page UTOL reference");

		const blankPdf = buildMinimalPdf([""]);
		const scanned = await extractPdfPages(blankPdf);
		expect(scanned.likelyScannedPdf).toBe(true);
	});

	it("extracts text from docx archives, blocks Office zip bombs via streaming limits, validates attachmentRef, and decodes RFC 5987 headers", () => {
		const docxBytes = zipSync({
			"word/document.xml": Buffer.from("<w:document><w:body><w:p><w:r><w:t>Hello UTOL Docx</w:t></w:r></w:p></w:body></w:document>"),
		});
		const mime = detectMimeFromMagicBytes(docxBytes, "notes.docx");
		expect(mime).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
		expect(extractOfficeXmlText(docxBytes, mime)?.text).toContain("Hello UTOL Docx");

		// Streaming ZIP-bomb guard: small compressed payload expanding past maxUnzippedBytes must throw FILE_TOO_LARGE
		const bigXml = `<w:document><w:body><w:p>${"A".repeat(80_000)}</w:p></w:body></w:document>`;
		const bombDocx = zipSync({
			"word/document.xml": Buffer.from(bigXml),
		});
		expect(bombDocx.byteLength).toBeLessThan(2000);
		expect(() =>
			extractOfficeXmlText(bombDocx, mime, 50_000, { maxUnzippedBytes: 10_000 }),
		).toThrowError(UtolError);
		try {
			extractOfficeXmlText(bombDocx, mime, 50_000, { maxUnzippedBytes: 10_000 });
		} catch (err) {
			expect((err as UtolError).code).toBe("FILE_TOO_LARGE");
		}

		// Entry count limit check
		const manyEntries: Record<string, Uint8Array> = {};
		for (let i = 0; i < 15; i++) {
			manyEntries[`extra/${i}.xml`] = Buffer.from("<x/>");
		}
		manyEntries["word/document.xml"] = Buffer.from("<w:t>hi</w:t>");
		const manyZip = zipSync(manyEntries);
		expect(() =>
			extractOfficeXmlText(manyZip, mime, 50_000, { maxEntries: 5 }),
		).toThrowError(UtolError);

		expect(hasAttachmentDisposition("attachment;filename*=utf-8'ja'%E8%AC%9B%E7%BE%A9.pdf")).toBe(true);
		expect(hasAttachmentDisposition("inline")).toBe(false);
		expect(decodeContentDispositionFilename("attachment;filename*=UTF-8'ja'%E8%AC%9B%E7%BE%A9.pdf")).toBe("講義.pdf");

		expect(sanitizeCacheBasename("../../etc/passwd")).toBe("passwd");
		expect(sanitizeCacheBasename("..")).toBe("file");

		const ref = parseAttachmentRef(
			"rep:2026_0340_FEN-EE2c08L1_01:654321:12345678-1234-4234-8234-1234567890ab",
		);
		expect(ref.kind).toBe("report");
		expect(() => parseAttachmentRef("rep:bad:1:2")).toThrowError(UtolError);
	});
});
