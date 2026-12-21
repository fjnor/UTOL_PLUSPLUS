import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { deltaToMarkdown, DocumentQuillIndex } from "../src/index.js";

describe("Quill AST extractor and Markdown conversion", () => {
	it("resolves concatenated editor IDs, IIFEs, object literals, CDATA escapes, DOM adjacency, and cross-script bindings", () => {
		const html = `
		<html><body>
			<div id="importantNotice">
				<script>
					/*<![CDATA[*/
					var _QuillUtil = {
						importantContents: (function(){ return new QuillUtil('importantBodyEditor', true); })()
					};
					/*]]>*/
				</script>
				<script>
					/*<![CDATA[*/
					_QuillUtil.importantContents.setJsonData("{\\"ops\\":[{\\"insert\\":\\"重要なお知らせ\\u3002\\"},{\\"insert\\":\\"\\\\n\\"}]}", 'reference');
					/*]]>*/
				</script>
				<div id="importantBodyEditor"></div>
			</div>

			<div class="material" id="900001">
				<script>
					/*<![CDATA[*/
					var _QuillUtilMat = {};
					_QuillUtilMat.materialContents_0 = (function () { return new QuillUtil('materialContentsBodyEditor'+0, true); })();
					_QuillUtilMat.materialContents_0.setJsonData("{\\"ops\\":[{\\"insert\\":\\"空\\\\n\\"}]}", 'reference');
					/*]]>*/
				</script>
				<div id="materialContentsBodyEditor0"></div>
			</div>

			<div class="material" id="900002">
				<script>
					/*<![CDATA[*/
					_QuillUtilMat.materialContents_1 = (function () { return new QuillUtil('materialContentsBodyEditor'+1, true); })();
					_QuillUtilMat.materialContents_1.setJsonData("{\\"ops\\":[{\\"insert\\":\\"Don\\'t forget \\"},{\\"insert\\":\\"Slide\\",\\"attributes\\":{\\"bold\\":true,\\"link\\":\\"https://example.com/a\\"}},{\\"insert\\":\\"\\\\n\\"}]}", 'reference');
					/*]]>*/
				</script>
				<div id="materialContentsBodyEditor1"></div>
			</div>
		</body></html>
		`;

		const $ = cheerio.load(html);
		const idx = new DocumentQuillIndex($);

		expect(idx.resolveEditor($, $("#importantBodyEditor")).markdown).toBe("重要なお知らせ。");
		expect(idx.resolveEditor($, $("#materialContentsBodyEditor0")).markdown).toBe("空");
		expect(idx.resolveEditor($, $("#materialContentsBodyEditor1")).markdown).toBe(
			"Don't forget [**Slide**](https://example.com/a)",
		);
	});

	it("treats empty delta and degrades gracefully on non-literal or non-JSON setJsonData", () => {
		const html = `
		<html><body>
			<script>
				var q1 = new QuillUtil('emptyEd', true);
				q1.setJsonData("{\\"ops\\":[{\\"insert\\":\\"\\\\n\\"}]}", 'reference');
				var q2 = new QuillUtil('varEd', true);
				q2.setJsonData(dynamicVariable, 'reference');
				var q3 = new QuillUtil('plainEd', true);
				q3.setJsonData("<p>Legacy text</p>", 'reference');
			</script>
			<div id="emptyEd"></div>
			<div id="varEd"></div>
			<div id="plainEd"></div>
		</body></html>
		`;

		const $ = cheerio.load(html);
		const idx = new DocumentQuillIndex($);

		expect(idx.resolveEditor($, $("#emptyEd"))).toEqual({
			markdown: "",
			warnings: [],
			embeddedImages: [],
		});

		const varRes = idx.resolveEditor($, $("#varEd"));
		expect(varRes.markdown).toBe("");
		expect(varRes.warnings.length).toBeGreaterThan(0);

		const plainRes = idx.resolveEditor($, $("#plainEd"));
		expect(plainRes.markdown).toBe("Legacy text");
		expect(plainRes.warnings.length).toBeGreaterThan(0);
	});

	it("formats lists, headers, formulas, unknown attributes, suppresses external image auto-load, and blocks unsafe link schemes", () => {
		const res = deltaToMarkdown({
			ops: [
				{ insert: "見出し", attributes: { color: "#ff0000" } },
				{ insert: "\n", attributes: { header: 2 } },
				{ insert: "項目1" },
				{ insert: "\n", attributes: { list: "bullet" } },
				{ insert: "危険リンク", attributes: { link: "javascript:alert(1)" } },
				{ insert: " " },
				{ insert: { formula: "x^2 + y^2 = z^2" } },
				{ insert: " " },
				{ insert: { image: "https://tracker.evil.example/pixel.png" } },
				{ insert: " " },
				{ insert: { image: "https://utol.ecc.u-tokyo.ac.jp/img/sample.png" } },
				{ insert: "\n" },
			],
		});
		expect(res.markdown).toContain("## 見出し");
		expect(res.markdown).toContain("- 項目1");
		expect(res.markdown).toContain("危険リンク $x^2 + y^2 = z^2$");
		expect(res.markdown).not.toContain("javascript:");
		expect(res.markdown).not.toContain("![");
		expect(res.markdown).toContain("[外部埋め込み画像(自動読込抑止): tracker.evil.example]");
		expect(res.markdown).toContain("[UTOL内埋め込み画像: /img/sample.png]");
		expect(res.warnings.some((w) => w.includes("tracker.evil.example"))).toBe(true);
	});
});
