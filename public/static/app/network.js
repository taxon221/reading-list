/** Counts requests that change data, so a slow read can tell it is outdated. */
export let writeCount = 0;

/** Forgets requests the page made on load, so later reads are always fresh. */
export function dropEarlyResponses() {
	delete window.earlyResponses;
}

// Access returns a useful 401 for AJAX requests rather than an HTML login redirect.
export function initNetwork() {
	const original = window.fetch.bind(window);
	window.fetch = (input, init = {}) => {
		const url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url,
			location.origin,
		);
		if (url.origin !== location.origin || !url.pathname.startsWith("/api/"))
			return original(input, init);
		const method = (init.method || input.method || "GET").toUpperCase();
		// Anything that changes data makes the early copies outdated.
		if (method !== "GET") {
			writeCount++;
			dropEarlyResponses();
		}
		const path = url.pathname + url.search;
		const early = window.earlyResponses?.[path];
		if (early) {
			delete window.earlyResponses[path];
			return early;
		}
		const headers = new Headers(
			init.headers || (typeof input !== "string" ? input.headers : undefined),
		);
		headers.set("X-Requested-With", "XMLHttpRequest");
		return original(input, {
			...init,
			headers,
			credentials: init.credentials || "same-origin",
		});
	};
}
