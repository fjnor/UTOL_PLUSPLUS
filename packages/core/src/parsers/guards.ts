import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";
import { UtolError } from "../errors.js";

export function assertValidUtolFullPageHtml(html: string): CheerioAPI {
	const $ = cheerio.load(html);
	const title = $("title").first().text().trim();

	if (
		title === "SystemError" ||
		$("body.system-error-body").length > 0 ||
		$("th.system-error-title-txt").length > 0
	) {
		throw new UtolError("UPSTREAM_ERROR", "UTOL returned a SystemError page", {
			detail: "SystemError",
		});
	}

	if (
		title === "UTOL login" ||
		$("form[action='/login']").length > 0 ||
		$("input[name='username'][type='text'], input[name='password'][type='password']").length >= 2
	) {
		throw new UtolError("AUTH_REQUIRED", "UTOL session is not authenticated");
	}

	return $;
}

export function assertValidAnnouncementFragment(html: string): CheerioAPI {
	const trimmed = html.trim();
	const errorMatch = trimmed.match(/infoOpenError[0-9A-Za-z]?/);
	if (errorMatch) {
		throw new UtolError("NOT_FOUND", "Announcement could not be opened", {
			detail: errorMatch[0],
		});
	}

	const $ = cheerio.load(html);
	const title = $("title").first().text().trim();
	if (title === "UTOL login" || $("form[action='/login']").length > 0) {
		throw new UtolError("AUTH_REQUIRED", "UTOL session is not authenticated");
	}
	if (title === "SystemError" || $("body.system-error-body").length > 0) {
		throw new UtolError("UPSTREAM_ERROR", "UTOL returned SystemError for announcement", {
			detail: "SystemError",
		});
	}
	if ($("#info_preview_coursetop").length === 0) {
		throw new UtolError("PARSE_ERROR", "Unexpected announcement fragment HTML");
	}
	return $;
}
