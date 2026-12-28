import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildBrowserCode, createBrowser, until } from "./browser-fixture";

const folder = mkdtempSync(join(tmpdir(), "reading-progress-ui-"));
const entry = join(folder, "entry.js");
await Bun.write(
	entry,
	`
import { initList } from ${JSON.stringify(resolve("public/static/app/list.js"))};
import { initReader } from ${JSON.stringify(resolve("public/static/app/reader.js"))};
import { state } from ${JSON.stringify(resolve("public/static/app/shared.js"))};
import { dropEarlyResponses, initNetwork } from ${JSON.stringify(resolve("public/static/app/network.js"))};
const app = { state };
state.authUi.currentUser = { email: "reader@example.com" };
initList(app); initReader(app);
window.progressFixture = { app, state, dropEarlyResponses, initNetwork };
`,
);
const code = await buildBrowserCode(entry);
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const item = () => ({
	id: 1,
	title: "Reading fixture",
	url: "/uploads/fixture.pdf",
	type: "pdf",
	tags: [],
	is_read: 0,
	reading_progress: "",
	created_at: "2026-11-04",
});
function openBrowser(
	fetch: (path: string, init?: RequestInit) => Promise<Response>,
) {
	const { browser, w, errors } = createBrowser();
	w.fetch = fetch;
	w.eval(code);
	const { app, state } = w.progressFixture;
	const progress = (ratio: number) => {
		w.dispatchEvent(
			new w.MessageEvent("message", {
				origin: "http://localhost",
				source: state.readerIframe.contentWindow,
				data: { type: "reading-progress", kind: "pdf", ratio },
			}),
		);
	};
	const close = () => {
		w.history.replaceState({}, "", "/");
		app.closeReader({ fromHistory: true });
	};
	return { browser, w, app, state, progress, errors, close };
}

test("shows progress immediately on close and never rolls it back for slow saves or an older library response", async () => {
	const writes: { ratio: number; resolve: (response: Response) => void }[] = [];
	let reads = 0;
	let releaseLibrary: ((response: Response) => void) | undefined;
	const fixture = openBrowser(async (path, init = {}) => {
		if (path.endsWith("/progress"))
			return new Promise<Response>((resolve) =>
				writes.push({
					ratio: JSON.parse(String(init.body)).progress.ratio,
					resolve,
				}),
			);
		if (path === "/api/items") {
			if (++reads > 1)
				return new Promise<Response>((resolve) => {
					releaseLibrary = resolve;
				});
			return Response.json([
				item(),
				{ ...item(), id: 2, title: "Untouched item" },
			]);
		}
		return Response.json([]);
	});
	const { app, w, progress, errors, close } = fixture;
	const label = () =>
		w.document.querySelector(".item-progress-label")?.textContent;
	try {
		await app.loadItems();
		const untouched = w.document.querySelector('.item[data-id="2"]');
		await app.openReader(1, "/uploads/fixture.pdf", "Reading fixture", "pdf");
		progress(0.25);
		close();
		expect(label()).toBe("25%");
		expect(reads).toBe(1);
		expect(w.document.querySelector('.item[data-id="2"]')).toBe(untouched);
		expect(writes.map((write) => write.ratio)).toEqual([0.25]);
		const staleRefresh = app.loadItems();
		await app.openReader(1, "/uploads/fixture.pdf", "Reading fixture", "pdf");
		progress(0.65);
		close();
		expect(label()).toBe("65%");
		expect(reads).toBe(2);
		expect(writes).toHaveLength(1);
		writes[0].resolve(Response.json({ success: true }));
		await until(() => writes.length === 2);
		expect(writes[1].ratio).toBe(0.65);
		expect(label()).toBe("65%");
		writes[1].resolve(Response.json({ success: true }));
		await until(() => w.localStorage.length === 0);
		releaseLibrary?.(
			Response.json([item(), { ...item(), id: 2, title: "Untouched item" }]),
		);
		await staleRefresh;
		expect(label()).toBe("65%");
		expect(errors).toEqual([]);
	} finally {
		fixture.browser.window.close();
	}
});

test("updates the highlight badge when highlights change in the reader or notes view", async () => {
	const highlight = { id: 5, item_id: 1, selected_text: "Quote", note: "" };
	let saved = [highlight];
	const fixture = openBrowser(async (path, init = {}) => {
		if (init.method === "DELETE") {
			saved = [];
			return Response.json({ success: true });
		}
		if (path.endsWith("/highlights")) return Response.json(saved);
		return Response.json(path === "/api/items" ? [item()] : []);
	});
	const { app, w, errors, close } = fixture;
	w.confirm = () => true;
	const badge = () =>
		w.document.querySelector(".item-has-highlights")?.textContent?.trim();
	try {
		await app.loadItems();
		expect(badge()).toBeUndefined();
		await app.openReader(1, "/uploads/fixture.pdf", "Reading fixture", "pdf");
		close();
		expect(badge()).toBe("1");
		await app.loadAllHighlights();
		(
			w.document.querySelector(
				'[data-action="delete-highlight-list"]',
			) as HTMLButtonElement
		).click();
		await until(() => badge() === undefined);
		expect(errors).toEqual([]);
	} finally {
		fixture.browser.window.close();
	}
});

test("refreshes the row being left when the reader jumps straight to another item", async () => {
	const fixture = openBrowser(async (path) =>
		Response.json(
			path === "/api/items"
				? [item(), { ...item(), id: 2, title: "Second" }]
				: [],
		),
	);
	const { app, w, progress, close } = fixture;
	try {
		await app.loadItems();
		await app.openReader(1, "/uploads/fixture.pdf", "Reading fixture", "pdf");
		progress(0.3);
		await app.openReader(2, "/uploads/fixture.pdf", "Second", "pdf");
		close();
		app.refreshList();
		expect(
			w.document.querySelector('.item[data-id="1"] .item-progress-label')
				?.textContent,
		).toBe("30%");
	} finally {
		fixture.browser.window.close();
	}
});

test("saves during continuous reading and updates completed filters immediately even if saving fails", async () => {
	let writes = 0;
	const fixture = openBrowser(async (path) => {
		if (path.endsWith("/progress")) {
			writes++;
			return Response.json({}, { status: 503 });
		}
		return Response.json(path === "/api/items" ? [item()] : []);
	});
	const { app, w, progress, state, close } = fixture;
	try {
		await app.loadItems();
		(
			w.document.querySelector('[data-status="unread"]') as HTMLButtonElement
		).click();
		await app.openReader(1, "/uploads/fixture.pdf", "Reading fixture", "pdf");
		for (const ratio of [0.1, 0.2, 0.3, 0.4, 0.5]) {
			progress(ratio);
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(writes).toBeGreaterThan(0);
		expect(state.currentReaderId).toBe(1);
		progress(0.99);
		close();
		expect(state.itemsById.get(1).is_read).toBe(1);
		expect(w.document.querySelector('.item[data-id="1"]')).toBeNull();
		(
			w.document.querySelector('[data-status="all"]') as HTMLButtonElement
		).click();
		expect(w.document.querySelector(".item-progress-label")?.textContent).toBe(
			"99%",
		);
		await app.loadItems();
		expect(w.document.querySelector(".item-progress-label")?.textContent).toBe(
			"99%",
		);
		expect(
			w.localStorage.getItem("reading-progress:reader@example.com:1"),
		).toContain("0.99");
	} finally {
		fixture.browser.window.close();
	}
});

test("keeps queued progress with its original account when accounts change", async () => {
	let writes = 0;
	const fixture = openBrowser(async (path) => {
		if (path.endsWith("/progress")) writes++;
		return Response.json(path === "/api/items" ? [item()] : []);
	});
	const { app, w, state, progress, close } = fixture;
	try {
		await app.loadItems();
		await app.openReader(1, "/uploads/fixture.pdf", "Reading fixture", "pdf");
		progress(0.4);
		state.authUi.currentUser = { email: "another@example.com" };
		w.dispatchEvent(new w.Event("reading:account-changed"));
		close();
		await app.loadItems();
		expect(writes).toBe(0);
		expect(
			w.localStorage.getItem("reading-progress:reader@example.com:1"),
		).toContain("0.4");
		expect(
			w.localStorage.getItem("reading-progress:another@example.com:1"),
		).toBeNull();
		expect(w.document.querySelector(".item-progress-label")?.textContent).toBe(
			"0%",
		);
	} finally {
		fixture.browser.window.close();
	}
});

test("fills a large list in batches and stops when the list is replaced", async () => {
	const many = Array.from({ length: 500 }, (_, index) => ({
		...item(),
		id: index + 1,
	}));
	const fixture = openBrowser(async (path) =>
		Response.json(path === "/api/items" ? many : []),
	);
	const { app, w } = fixture;
	const ids = () =>
		[...w.document.querySelectorAll("#items-list .item")].map((row) =>
			Number((row as HTMLElement).dataset.id),
		);
	try {
		await app.loadItems();
		expect(ids().length).toBeLessThan(500);
		await until(() => ids().length === 500);
		expect(ids()).toEqual(many.map((entry) => entry.id));

		// Signing out empties the list; no leftover batch may refill it.
		app.refreshList();
		expect(ids().length).toBeLessThan(500);
		w.document.getElementById("items-list")?.replaceChildren();
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(ids()).toEqual([]);
	} finally {
		fixture.browser.window.close();
	}
});

test("uses each early response once and drops the rest after a change or sign-out", async () => {
	const requests: string[] = [];
	const { browser, w } = createBrowser();
	w.fetch = async (path: string, init: RequestInit = {}) => {
		requests.push(`${init.method || "GET"} ${path}`);
		return Response.json("network");
	};
	w.Headers = Headers;
	w.eval(code);
	const { dropEarlyResponses, initNetwork } = w.progressFixture;
	initNetwork();
	const start = () => {
		w.earlyResponses = {
			"/api/items": Promise.resolve(Response.json("early")),
			"/api/tags": Promise.resolve(Response.json("early")),
		};
	};
	const read = async (path: string) => (await w.fetch(path)).json();
	try {
		start();
		expect(await read("/api/items")).toBe("early");
		expect(await read("/api/items")).toBe("network");
		await w.fetch("/api/items/1", { method: "PATCH" });
		expect(await read("/api/tags")).toBe("network");
		start();
		dropEarlyResponses();
		expect(await read("/api/items")).toBe("network");
		expect(requests).toHaveLength(4);
	} finally {
		browser.window.close();
	}
});

test("shows an article before its highlights arrive and still counts them", async () => {
	let releaseHighlights: ((response: Response) => void) | undefined;
	const article = {
		...item(),
		url: "https://example.com/story",
		type: "article",
	};
	const fixture = openBrowser(async (path) => {
		if (path.endsWith("/highlights"))
			return new Promise<Response>((resolve) => {
				releaseHighlights = resolve;
			});
		if (path.endsWith("/content"))
			return Response.json({
				type: "html",
				title: "Story",
				byline: "",
				excerpt: "",
				content: "<p>Quote</p>",
			});
		return Response.json(path === "/api/items" ? [article] : []);
	});
	const { app, w, state, close } = fixture;
	w.URL.createObjectURL = () => "about:blank";
	w.URL.revokeObjectURL = () => {};
	try {
		await app.loadItems();
		await app.openReader(1, article.url, "Story", "article");
		expect(w.document.querySelector("#reader-content iframe")).toBeTruthy();
		expect(state.currentHighlights).toEqual([]);
		releaseHighlights?.(
			Response.json([{ id: 5, item_id: 1, selected_text: "Quote", note: "" }]),
		);
		await until(() => state.currentHighlights.length === 1);
		close();
		expect(
			w.document.querySelector(".item-has-highlights")?.textContent?.trim(),
		).toBe("1");
	} finally {
		fixture.browser.window.close();
	}
});

test("marks an item read before the server answers and undoes it if saving fails", async () => {
	let answer: ((response: Response) => void) | undefined;
	const { browser, w, app } = openBrowser((path, init) => {
		if (init?.method === "PATCH")
			return new Promise((resolve) => {
				answer = resolve;
			});
		return Promise.resolve(
			Response.json(path === "/api/items" ? [item()] : []),
		);
	});
	await app.loadItems();
	const row = () => w.document.querySelector(".item") as HTMLElement;
	const tap = () =>
		(row().querySelector('[data-action="toggle-read"]') as HTMLElement).click();

	tap();
	expect(row().classList.contains("read")).toBe(true);
	answer?.(new Response("{}", { status: 500 }));
	await until(() => !row().classList.contains("read"));

	tap();
	answer?.(Response.json({}));
	await Bun.sleep(5);
	expect(row().classList.contains("read")).toBe(true);
	browser.window.close();
});

test("shows changes made elsewhere when the app comes back to the front", async () => {
	let library = [item()];
	let reads = 0;
	let duringRead: (() => void) | undefined;
	const { browser, w, app } = openBrowser(async (path, init) => {
		if (path !== "/api/items" || init?.method) return Response.json([]);
		reads++;
		const body = JSON.stringify(library);
		duringRead?.();
		duringRead = undefined;
		return new Response(body);
	});
	w.progressFixture.initNetwork();
	await app.loadItems();
	const row = () => w.document.querySelector('.item[data-id="1"]');
	const first = row();
	let now = Date.now();
	w.Date.now = () => now;
	const comeBack = (after: number) => {
		now += after;
		w.document.dispatchEvent(new w.Event("visibilitychange"));
	};

	// A quick app switch doesn't reload anything.
	comeBack(1_000);
	expect(reads).toBe(1);

	// Something is saved while the first check is on its way, so it checks again.
	duringRead = () => {
		library = [{ ...item(), id: 2, title: "Saved on another device" }, item()];
		void w.fetch("/api/items/9", { method: "PATCH" });
	};
	comeBack(60_000);
	await until(() => w.document.querySelectorAll(".item").length === 2);
	expect(reads).toBe(3);
	expect(w.document.getElementById("library-status")?.textContent).toBe("");
	// Unchanged rows are reused rather than rebuilt.
	expect(row()).toBe(first);
	browser.window.close();
});
