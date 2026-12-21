import type { BridgeOperation, UtolHttpOperation } from "./operations.js";

export interface FetchTextResult {
	status: number;
	url: string;
	redirected: boolean;
	contentType: string;
	bodyText: string;
}

export interface FetchBinaryResult {
	status: number;
	url: string;
	contentType: string;
	contentDisposition: string;
	data: Uint8Array;
}

export interface FetcherStatus {
	mode: "bridge" | "standalone" | "none";
	bridgeConnected: boolean;
	extensionVersion?: string;
}

export interface UtolFetcher {
	getStatus(): Promise<FetcherStatus>;
	fetchText(op: UtolHttpOperation): Promise<FetchTextResult>;
	fetchBinary(op: UtolHttpOperation): Promise<FetchBinaryResult>;
	getCourseMemos(courseIds: string[]): Promise<Record<string, string>>;
	executeOperation?(op: BridgeOperation): Promise<unknown>;
}
