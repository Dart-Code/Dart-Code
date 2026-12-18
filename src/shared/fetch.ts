import * as http from "http";
import * as https from "https";
import * as zlib from "zlib";

// Standard HTTP redirect status codes that preserve/switch to GET.
const redirectStatusCodes: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export class WebClient {
	public static readonly maxRedirects = 10;
	private readonly userAgent: string;

	constructor(extensionVersion: string) {
		this.userAgent = `Dart-Code/${extensionVersion} (https://dartcode.org/)`;
	}

	/**
	 * Fetches `urlString` via HTTP/HTTPS GET, following up to `WebClient.maxRedirects` redirects.
	 */
	public fetch(urlString: string, headers: http.OutgoingHttpHeaders = {}): Promise<string> {
		return this.fetchWithRedirects(urlString, headers, 0);
	}

	private fetchWithRedirects(urlString: string, headers: http.OutgoingHttpHeaders, redirectCount: number): Promise<string> {
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(urlString);
		} catch {
			return Promise.reject(new Error(`Cannot fetch URL ${urlString}`));
		}

		if ((parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") || !parsedUrl.hostname)
			return Promise.reject(new Error(`Cannot fetch URL ${urlString}`));

		const isHttps = parsedUrl.protocol === "https:";
		const path = `${parsedUrl.pathname}${parsedUrl.search}`;

		return new Promise<string>((resolve, reject) => {
			const options: http.RequestOptions = {
				headers: {
					...headers,
					"User-Agent": this.userAgent,
				},
				method: "GET",
			};

			const onResponse = (res: http.IncomingMessage) => this.handleResponse(parsedUrl, headers, res, resolve, reject, path, redirectCount);
			const req = isHttps ? https.request(parsedUrl, options, onResponse) : http.request(parsedUrl, options, onResponse);
			req.on("error", reject);
			req.end();
		});
	}

	private handleResponse(requestUrl: URL, headers: http.OutgoingHttpHeaders, resp: http.IncomingMessage, resolve: (value: string | PromiseLike<string>) => void, reject: (reason?: unknown) => void, path: string, redirectCount: number): void {
		resp.on("error", reject);
		if (!resp?.statusCode) {
			resp.resume();
			reject(new Error(`Failed to get ${path}: ${resp?.statusMessage}`));
			return;
		}

		if (redirectStatusCodes.has(resp.statusCode)) {
			resp.resume();
			if (redirectCount >= WebClient.maxRedirects) {
				reject(new Error(`Too many redirects (${WebClient.maxRedirects}) for ${path}`));
				return;
			}
			const newLocation = resp.headers.location?.trim();
			if (!newLocation) {
				reject(new Error(`Redirect with no 'location' header for ${path}: ${resp.statusCode}: ${resp.statusMessage}`));
				return;
			}
			let resolvedLocation: string;
			try {
				resolvedLocation = new URL(newLocation, requestUrl).toString();
			} catch {
				reject(new Error(`Invalid redirect location '${newLocation}' for ${path}`));
				return;
			}
			resolve(this.fetchWithRedirects(resolvedLocation, headers, redirectCount + 1));
			return;
		}

		if (resp.statusCode < 200 || resp.statusCode >= 300) {
			resp.resume();
			reject(new Error(`Bad status code for ${path}: ${resp.statusCode}: ${resp.statusMessage}`));
			return;
		}

		const chunks: Buffer[] = [];
		resp.on("data", (b: Buffer) => chunks.push(b));
		resp.on("end", () => {
			const buffer = Buffer.concat(chunks);
			const encoding = resp.headers["content-encoding"];
			if (encoding === "gzip") {
				zlib.gunzip(buffer, (err, decoded) => {
					if (err)
						reject(err);

					else
						resolve(decoded?.toString());
				});
			} else {
				resolve(buffer.toString());
			}
		});
	}
}

