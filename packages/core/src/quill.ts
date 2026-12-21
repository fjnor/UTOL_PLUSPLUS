import * as acorn from "acorn";
import type { CheerioAPI } from "cheerio";
import { UTOL_ORIGIN } from "./operations.js";

type CheerioSelection = ReturnType<CheerioAPI>;

export interface QuillDeltaOp {
	insert: string | Record<string, unknown>;
	attributes?: Record<string, unknown>;
}

export interface QuillDelta {
	ops: QuillDeltaOp[];
}

export interface QuillRenderResult {
	markdown: string;
	warnings: string[];
	embeddedImages: string[];
}

interface RawQuillCall {
	editorId?: string;
	isLiteral: boolean;
	rawLiteral?: string;
}

interface AstNode {
	type: string;
	[key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
	return typeof value === "object" && value !== null && "type" in value;
}

function evalSimpleStringExpr(node: unknown): string | undefined {
	if (!isAstNode(node)) return undefined;
	if (node.type === "Literal") {
		if (typeof node.value === "string" || typeof node.value === "number") {
			return String(node.value);
		}
		return undefined;
	}
	if (node.type === "BinaryExpression" && node.operator === "+") {
		const left = evalSimpleStringExpr(node.left);
		const right = evalSimpleStringExpr(node.right);
		if (left !== undefined && right !== undefined) {
			return left + right;
		}
	}
	return undefined;
}

function getPropertyName(propNode: unknown, computed: boolean): string | undefined {
	if (!isAstNode(propNode)) return undefined;
	if (!computed && propNode.type === "Identifier" && typeof propNode.name === "string") {
		return propNode.name;
	}
	if (propNode.type === "Literal" && (typeof propNode.value === "string" || typeof propNode.value === "number")) {
		return String(propNode.value);
	}
	return undefined;
}

function memberPathKey(node: unknown): string | undefined {
	if (!isAstNode(node)) return undefined;
	if (node.type === "Identifier" && typeof node.name === "string") {
		return node.name;
	}
	if (node.type === "MemberExpression") {
		const objKey = memberPathKey(node.object);
		const propName = getPropertyName(node.property, Boolean(node.computed));
		if (objKey && propName) {
			return `${objKey}.${propName}`;
		}
	}
	return undefined;
}

function findReturnedQuillId(node: unknown): string | undefined {
	if (!isAstNode(node)) return undefined;
	if (node.type === "ReturnStatement") {
		return findQuillEditorIdInExpr(node.argument);
	}
	for (const val of Object.values(node)) {
		if (Array.isArray(val)) {
			for (const item of val) {
				const found = findReturnedQuillId(item);
				if (found) return found;
			}
		} else if (isAstNode(val)) {
			// Do not descend into nested function expressions other than direct block/control flow
			if (val.type !== "FunctionExpression" && val.type !== "ArrowFunctionExpression") {
				const found = findReturnedQuillId(val);
				if (found) return found;
			}
		}
	}
	return undefined;
}

function findQuillEditorIdInExpr(node: unknown): string | undefined {
	if (!isAstNode(node)) return undefined;
	if (
		node.type === "NewExpression" &&
		isAstNode(node.callee) &&
		node.callee.type === "Identifier" &&
		node.callee.name === "QuillUtil"
	) {
		const args = Array.isArray(node.arguments) ? node.arguments : [];
		return evalSimpleStringExpr(args[0]);
	}
	if (node.type === "CallExpression" && isAstNode(node.callee)) {
		if (
			node.callee.type === "FunctionExpression" ||
			node.callee.type === "ArrowFunctionExpression"
		) {
			if (node.callee.type === "ArrowFunctionExpression" && node.callee.expression) {
				return findQuillEditorIdInExpr(node.callee.body);
			}
			return findReturnedQuillId(node.callee.body);
		}
	}
	return undefined;
}

function walkAstInOrder(node: unknown, visitor: (n: AstNode) => void): void {
	if (!isAstNode(node)) return;
	visitor(node);
	for (const [key, val] of Object.entries(node)) {
		if (key === "loc" || key === "range") continue;
		if (Array.isArray(val)) {
			for (const item of val) walkAstInOrder(item, visitor);
		} else if (isAstNode(val)) {
			walkAstInOrder(val, visitor);
		}
	}
}

function bindObjectProps(
	prefix: string,
	objExpr: AstNode,
	bindings: Map<string, string>,
): void {
	const props = Array.isArray(objExpr.properties) ? objExpr.properties : [];
	for (const prop of props) {
		if (!isAstNode(prop) || prop.type !== "Property") continue;
		const key = getPropertyName(prop.key, Boolean(prop.computed));
		if (!key) continue;
		const editorId = findQuillEditorIdInExpr(prop.value);
		if (editorId) {
			bindings.set(`${prefix}.${key}`, editorId);
		}
	}
}

export function extractQuillCallsFromScript(
	scriptText: string,
	sharedBindings?: Map<string, string>,
): RawQuillCall[] {
	const trimmed = scriptText.trim();
	if (!trimmed.includes("setJsonData") && !trimmed.includes("QuillUtil")) {
		return [];
	}

	let ast: unknown;
	try {
		ast = acorn.parse(trimmed, {
			ecmaVersion: "latest",
			sourceType: "script",
		});
	} catch {
		return [];
	}

	const bindings = sharedBindings ?? new Map<string, string>();
	const calls: RawQuillCall[] = [];

	walkAstInOrder(ast, (node) => {
		if (
			node.type === "VariableDeclarator" &&
			isAstNode(node.id) &&
			node.id.type === "Identifier" &&
			typeof node.id.name === "string" &&
			node.init
		) {
			const editorId = findQuillEditorIdInExpr(node.init);
			if (editorId) {
				bindings.set(node.id.name, editorId);
			} else if (isAstNode(node.init) && node.init.type === "ObjectExpression") {
				bindObjectProps(node.id.name, node.init, bindings);
			} else {
				const alias = memberPathKey(node.init);
				if (alias && bindings.has(alias)) {
					const target = bindings.get(alias);
					if (target) bindings.set(node.id.name, target);
				}
			}
			return;
		}

		if (node.type === "AssignmentExpression" && node.operator === "=") {
			const leftKey = memberPathKey(node.left);
			if (!leftKey) return;
			const editorId = findQuillEditorIdInExpr(node.right);
			if (editorId) {
				bindings.set(leftKey, editorId);
			} else if (isAstNode(node.right) && node.right.type === "ObjectExpression") {
				bindObjectProps(leftKey, node.right, bindings);
			} else {
				const alias = memberPathKey(node.right);
				if (alias && bindings.has(alias)) {
					const target = bindings.get(alias);
					if (target) bindings.set(leftKey, target);
				}
			}
			return;
		}

		if (node.type === "CallExpression" && isAstNode(node.callee)) {
			const callee = node.callee;
			if (callee.type !== "MemberExpression") return;
			const methodName = getPropertyName(callee.property, Boolean(callee.computed));
			if (methodName !== "setJsonData") return;

			let editorId = findQuillEditorIdInExpr(callee.object);
			if (!editorId) {
				const objKey = memberPathKey(callee.object);
				if (objKey) editorId = bindings.get(objKey);
			}

			const args = Array.isArray(node.arguments) ? node.arguments : [];
			const arg0 = args[0];
			if (isAstNode(arg0) && arg0.type === "Literal" && typeof arg0.value === "string") {
				calls.push({
					editorId,
					isLiteral: true,
					rawLiteral: arg0.value,
				});
			} else {
				calls.push({
					editorId,
					isLiteral: false,
				});
			}
		}
	});

	return calls;
}

function sanitizeLinkUrl(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	try {
		const url = new URL(trimmed);
		if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") {
			return url.toString();
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function formatInlineText(text: string, attrs?: Record<string, unknown>): string {
	if (!text) return "";
	if (!attrs) return text;

	let out = text;
	const link = typeof attrs.link === "string" ? sanitizeLinkUrl(attrs.link) : undefined;
	if (attrs.code === true) {
		const escaped = out.replace(/`/g, "\\`");
		out = `\`${escaped}\``;
	} else {
		if (attrs.bold === true) out = `**${out}**`;
		if (attrs.italic === true) out = `*${out}*`;
		if (attrs.strike === true) out = `~~${out}~~`;
	}
	if (link) {
		out = `[${out}](${link})`;
	}
	return out;
}

export function deltaToMarkdown(delta: QuillDelta): QuillRenderResult {
	const warnings: string[] = [];
	const embeddedImages: string[] = [];
	const lines: Array<{ text: string; attrs?: Record<string, unknown> }> = [];
	let currentLine = "";

	for (const op of delta.ops) {
		if (!op || op.insert === undefined || op.insert === null) continue;
		const attrs = op.attributes && typeof op.attributes === "object" ? op.attributes : undefined;

		if (typeof op.insert === "string") {
			const parts = op.insert.split("\n");
			for (let i = 0; i < parts.length; i++) {
				const segment = parts[i] ?? "";
				// Apply inline attributes only (block attributes live on the '\n' terminator)
				currentLine += formatInlineText(segment, attrs);
				if (i < parts.length - 1) {
					lines.push({ text: currentLine, attrs });
					currentLine = "";
				}
			}
			continue;
		}

		if (typeof op.insert === "object") {
			if (typeof op.insert.formula === "string") {
				currentLine += `$${op.insert.formula.trim()}$`;
			} else if (typeof op.insert.image === "string") {
				const imgSrc = op.insert.image;
				if (imgSrc.startsWith("data:image/")) {
					embeddedImages.push(imgSrc);
					currentLine += "[埋め込み画像(data URI)]";
				} else {
					const safeUrl = sanitizeLinkUrl(imgSrc);
					if (safeUrl) {
						embeddedImages.push(safeUrl);
						const parsedImg = new URL(safeUrl);
						if (parsedImg.origin === UTOL_ORIGIN) {
							currentLine += `[UTOL内埋め込み画像: ${parsedImg.pathname}]`;
						} else {
							currentLine += `[外部埋め込み画像(自動読込抑止): ${parsedImg.host}]`;
							warnings.push(`External image auto-load suppressed for privacy (${parsedImg.host})`);
						}
					} else {
						currentLine += "[埋め込み画像]";
					}
				}
			} else {
				warnings.push(`Unsupported Quill embed op: ${Object.keys(op.insert).join(",")}`);
			}
		}
	}

	if (currentLine.length > 0) {
		lines.push({ text: currentLine });
	}

	const rendered: string[] = [];
	let inCodeBlock = false;
	let orderedCounters = new Map<number, number>();

	for (const line of lines) {
		const attrs = line.attrs ?? {};
		const isCode = attrs["code-block"] !== undefined && attrs["code-block"] !== false;

		if (isCode && !inCodeBlock) {
			const lang = typeof attrs["code-block"] === "string" ? attrs["code-block"] : "";
			rendered.push(`\`\`\`${lang}`);
			inCodeBlock = true;
		} else if (!isCode && inCodeBlock) {
			rendered.push("```");
			inCodeBlock = false;
		}

		if (isCode) {
			rendered.push(line.text);
			continue;
		}

		const indentNum = typeof attrs.indent === "number" && attrs.indent > 0 ? Math.min(attrs.indent, 6) : 0;
		const indent = "  ".repeat(indentNum);

		if (attrs.list === "bullet") {
			orderedCounters.clear();
			rendered.push(`${indent}- ${line.text}`);
		} else if (attrs.list === "ordered") {
			const nextNum = (orderedCounters.get(indentNum) ?? 0) + 1;
			orderedCounters.set(indentNum, nextNum);
			rendered.push(`${indent}${nextNum}. ${line.text}`);
		} else {
			orderedCounters.clear();
			if (typeof attrs.header === "number" && attrs.header >= 1 && attrs.header <= 6) {
				rendered.push(`${"#".repeat(attrs.header)} ${line.text}`);
			} else if (attrs.blockquote === true) {
				rendered.push(`> ${line.text}`);
			} else {
				rendered.push(line.text);
			}
		}
	}

	if (inCodeBlock) {
		rendered.push("```");
	}

	const joined = rendered.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return {
		markdown: joined,
		warnings,
		embeddedImages,
	};
}

export function decodeQuillPayload(call: RawQuillCall): QuillRenderResult {
	if (!call.isLiteral) {
		return {
			markdown: "",
			warnings: ["Quill setJsonData argument is not a string literal"],
			embeddedImages: [],
		};
	}

	const raw = (call.rawLiteral ?? "").trim();
	if (!raw) {
		return { markdown: "", warnings: [], embeddedImages: [] };
	}

	try {
		const parsed = JSON.parse(raw) as unknown;
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"ops" in parsed &&
			Array.isArray((parsed as { ops: unknown }).ops)
		) {
			const delta = parsed as QuillDelta;
			const result = deltaToMarkdown(delta);
			return result;
		}
		return {
			markdown: typeof parsed === "string" ? parsed.trim() : "",
			warnings: ["Quill JSON did not contain an ops array"],
			embeddedImages: [],
		};
	} catch {
		// Legacy plain-text or HTML fallback inside setJsonData
		const stripped = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
		return {
			markdown: stripped,
			warnings: ["Quill payload was not valid JSON; degraded to plain text"],
			embeddedImages: [],
		};
	}
}

export class DocumentQuillIndex {
	private readonly byEditorId = new Map<string, RawQuillCall[]>();
	private readonly scriptCallsMap = new Map<unknown, RawQuillCall[]>();
	private readonly sharedBindings = new Map<string, string>();
	private readonly unresolvedCalls: RawQuillCall[] = [];

	constructor(private readonly $: CheerioAPI) {
		$("script:not([src])").each((_idx, el) => {
			const text = $(el).text();
			const calls = extractQuillCallsFromScript(text, this.sharedBindings);
			if (calls.length === 0) return;
			this.scriptCallsMap.set(el, calls);
			for (const call of calls) {
				if (call.editorId) {
					const list = this.byEditorId.get(call.editorId) ?? [];
					list.push(call);
					this.byEditorId.set(call.editorId, list);
				} else {
					this.unresolvedCalls.push(call);
				}
			}
		});
	}

	/**
	 * Resolves Quill content for a target editor element using:
	 * 1) Preceding/adjacent <script> tag in the same container (DOM adjacency)
	 * 2) Exact resolved editorId match from page-wide AST analysis
	 * 3) Single unresolved setJsonData fallback when only one target editor div exists on the page
	 */
	resolveEditor($: CheerioAPI, editorEl: CheerioSelection): QuillRenderResult {
		if (editorEl.length === 0) {
			return { markdown: "", warnings: [], embeddedImages: [] };
		}

		const editorId = editorEl.attr("id");

		// 1. DOM adjacency: look at immediate preceding <script> or sibling <script>s inside parent
		const prev = editorEl.prev();
		if (prev.length > 0 && prev.is("script:not([src])")) {
			const node = prev.get(0);
			const calls = node ? this.scriptCallsMap.get(node) : undefined;
			const matched = this.pickBestCall(calls, editorId);
			if (matched) return decodeQuillPayload(matched);
		}

		const parentScripts = editorEl.parent().children("script:not([src])").toArray();
		for (const scriptNode of parentScripts) {
			const calls = this.scriptCallsMap.get(scriptNode);
			const matched = this.pickBestCall(calls, editorId, false);
			if (matched) return decodeQuillPayload(matched);
		}

		// 2. Page-wide AST lookup by resolved editorId (handles cross-<script> bindings)
		if (editorId) {
			const calls = this.byEditorId.get(editorId);
			const matched = this.pickBestCall(calls, editorId, false);
			if (matched) return decodeQuillPayload(matched);
		}

		// 3. Single unresolved call + single editor element on document
		if (this.unresolvedCalls.length === 1 && $('[id*="Editor"], #topInofrmationDetailParts').length === 1) {
			const single = this.unresolvedCalls[0];
			if (single) return decodeQuillPayload(single);
		}

		// Fallback if editor div already contained static text in raw HTML
		const staticText = editorEl.text().trim();
		if (staticText) {
			return { markdown: staticText, warnings: [], embeddedImages: [] };
		}

		if (this.unresolvedCalls.length > 0) {
			return {
				markdown: "",
				warnings: ["Unresolved Quill setJsonData call could not be matched to editor"],
				embeddedImages: [],
			};
		}
		return { markdown: "", warnings: [], embeddedImages: [] };
	}

	private pickBestCall(
		calls: RawQuillCall[] | undefined,
		editorId: string | undefined,
		allowSingleUnresolved = true,
	): RawQuillCall | undefined {
		if (!calls || calls.length === 0) return undefined;
		if (editorId) {
			const exactLiteral = calls.find((c) => c.editorId === editorId && c.isLiteral);
			if (exactLiteral) return exactLiteral;
			const exactAny = calls.find((c) => c.editorId === editorId);
			if (exactAny) return exactAny;
		}
		if (allowSingleUnresolved && calls.length === 1 && !calls[0]?.editorId) {
			return calls[0];
		}
		return undefined;
	}
}
