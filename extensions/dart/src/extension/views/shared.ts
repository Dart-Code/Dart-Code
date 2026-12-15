import * as crypto from "crypto";
import { Logger } from "../../../../../src/shared/interfaces";
import { envUtils } from "../../../../../src/shared/vscode/utils";
import { requiresAuthIframes } from "../../../../../src/shared/vscode/utils_cloud";

/**
 * Generates a random per-webview token used to authenticate extension-host messages.
 */
export function generateWebviewToken(): string {
	return crypto.randomBytes(16).toString("hex");
}

/**
 * Generates a random CSP nonce for a single webview HTML render.
 */
export function generateWebviewNonce(): string {
	return crypto.randomBytes(16).toString("base64");
}

/**
 * Inline webview helper that parses a candidate iframe/auth URL and returns its
 * normalized `http:`/`https:` origin for `postMessage` origin verification.
 *
 * Returns `undefined` when the input is not a valid `http:` or `https:` URL
 * with a concrete (non-`"null"`) origin, so callers skip loading unexpected
 * schemes and never store `"null"` as an expected `postMessage` origin.
 */
export const getValidFrameOriginFunction = `
	function getValidFrameOrigin(urlString) {
		if (typeof urlString !== "string")
			return undefined;
		try {
			const url = new URL(urlString);
			// Only allow http(s) frames and auth URLs.
			if (url.protocol !== "http:" && url.protocol !== "https:")
				return undefined;
			// Reject opaque "null" origins so postMessage origin checks never match "null".
			if (!url.origin || url.origin === "null")
				return undefined;
			return url.origin;
		} catch {
			return undefined;
		}
	}
`;

export const handleUrlAuthFunction = `
	async function handleUrlAuth(urls) {
		try {
			if (!Array.isArray(urls))
				return;

			const promises = urls.map((url) => new Promise((resolve) => {
				if (!getValidFrameOrigin(url)) {
					resolve();
					return;
				}
				let done = false;
				let timeoutId;
				const iframe = document.createElement("iframe");
				iframe.src = url;
				iframe.classList.add("hidden");

				function cleanupAndResolve() {
					if (done) return;
					done = true;
					clearTimeout(timeoutId);
					iframe.remove();
					resolve();
				};

				iframe.onload = cleanupAndResolve;
				iframe.onerror = cleanupAndResolve;
				// 5s timeout so we don't wait forever if there's no response.
				timeoutId = setTimeout(cleanupAndResolve, 5000);

				// Add the frame to start the load.
				document.body.appendChild(iframe);
			}));

			// Wait for all the individual promises to complete concurrently.
			await Promise.all(promises);
		} catch (e) {
		 	// Just log an errors, we never want to prevent trying to load the real view.
			console.warn(e);
		}
	}
`;

/// A URL to show in a webview, along with additional URLs that might need to first be run through a hidden iframe
/// to trigger authentication.
export interface WebViewUrls {
	viewUrl: string;
	authUrls: string[] | undefined;
}

/// Exposes all URLs through envUtils.exposeUrl and maps the auth URLs onto the necessary
/// HTTP(S) urls for using in the auth iframe.
///
/// If the current platform doesn't require auth URLs, authUrls will be dropped.
export async function exposeWebViewUrls(urls: WebViewUrls, logger: Logger): Promise<WebViewUrls> {
	return {
		viewUrl: await envUtils.exposeUrl(urls.viewUrl, logger),
		authUrls: urls.authUrls?.length && requiresAuthIframes()
			? await Promise.all(urls.authUrls.map(computeAuthFrameUri).map((url) => envUtils.exposeUrl(url, logger)))
			: undefined,
	};
}

/// Given a string like wss://12345-firebase-test-connect-1234567.cluster-abcdef.cloudworkstations.dev/iN6zXu7VpYc=/ws
/// returns a HTTP(S) url like https://12345-firebase-test-connect-1234567.cluster-abcdef.cloudworkstations.dev/iN6zXu7VpYc=/ws
/// that can be used inside a hidden iframe to trigger auth cookies so that client apps like DevTools can connect over WebSockets.
function computeAuthFrameUri(urlString: string): string {
	let uri: URL;
	try {
		uri = new URL(urlString);
	} catch {
		return urlString;
	}

	if (uri.protocol === "wss:")
		uri.protocol = "https";
	else if (uri.protocol === "ws:")
		uri.protocol = "http";
	uri.pathname = "";

	return uri.toString();
}
