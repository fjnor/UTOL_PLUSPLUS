export type ErrorCode =
	| "AUTH_REQUIRED"
	| "BRIDGE_OFFLINE"
	| "FORBIDDEN_ACTION"
	| "NOT_FOUND"
	| "UPSTREAM_ERROR"
	| "FILE_TOO_LARGE"
	| "RATE_LIMITED"
	| "PARSE_ERROR";

export interface SafeErrorPayload {
	code: ErrorCode;
	message: string;
	detail?: string;
	retryable: boolean;
}

const RETRYABLE_CODES = new Set<ErrorCode>(["RATE_LIMITED", "UPSTREAM_ERROR"]);

export class UtolError extends Error {
	public readonly code: ErrorCode;
	public readonly detail?: string;
	public readonly retryable: boolean;

	constructor(
		code: ErrorCode,
		message: string,
		options?: { detail?: string; cause?: unknown; retryable?: boolean },
	) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "UtolError";
		this.code = code;
		this.detail = options?.detail;
		this.retryable = options?.retryable ?? RETRYABLE_CODES.has(code);
	}
}

export function toSafeErrorPayload(err: unknown): SafeErrorPayload {
	if (err instanceof UtolError) {
		return {
			code: err.code,
			message: err.message,
			...(err.detail ? { detail: err.detail } : {}),
			retryable: err.retryable,
		};
	}

	const message = err instanceof Error ? err.message : String(err ?? "Unknown error");
	return {
		code: "UPSTREAM_ERROR",
		message: message.slice(0, 300),
		retryable: false,
	};
}
