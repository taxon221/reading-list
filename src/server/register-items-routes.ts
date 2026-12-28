import {
	canonicalItemUrl,
	enrichSavedItem,
	findDuplicateItem,
	savedType,
} from "./article-store";
import type { Context, Hono } from "hono";
import { db } from "../db";
import { getCurrentUser } from "./auth";
import { normalizeStoredPreviewImage } from "./content-utils";
import {
	attachTagsToItem,
	deleteOwnedItem,
	getItemTags,
	getOwnedHighlight,
	getOwnedItem,
	getOwnedUploadMapping,
	getUserSavedViews,
	removeUploadedFile,
	setUserSavedViews,
} from "./item-store";
import { cachedJson } from "./response-cache";
import type { AppBindings, ItemRow } from "./types";

type JsonObject = Record<string, unknown>;

/** Reads a JSON object body, or null when the body is malformed or not an object. */
async function readJsonObject(c: Context): Promise<JsonObject | null> {
	const body: unknown = await c.req.json().catch(() => null);
	return body && typeof body === "object" && !Array.isArray(body)
		? (body as JsonObject)
		: null;
}

const text = (value: unknown) =>
	typeof value === "string" ? value : value == null ? "" : String(value);
const invalidBody = { error: "Send a JSON object." };

/**
 * Tags are saved lowercased, but older imports may not be. SQLite's lower()
 * only folds ASCII, so also match the exact names the client sent.
 */
function tagNameMatch(column: string, names: string[]) {
	const lowered = names.map((name) => name.toLowerCase());
	const placeholders = (list: string[]) => list.map(() => "?").join(",");
	return {
		sql: `(${column} IN (${placeholders(names)}) OR lower(${column}) IN (${placeholders(lowered)}))`,
		params: [...names, ...lowered],
	};
}

function attachTagsAndCounts(userId: number, items: ItemRow[]) {
	if (items.length === 0) return [];

	const tagRows = db
		.query(
			`SELECT it.item_id, t.name
			FROM item_tags it
			JOIN tags t ON t.id = it.tag_id
			WHERE t.user_id = ?
			ORDER BY it.item_id, t.name`,
		)
		.all(userId) as { item_id: number; name: string }[];
	const tagsByItem = new Map<number, string[]>();
	for (const row of tagRows) {
		const list = tagsByItem.get(row.item_id);
		if (list) list.push(row.name);
		else tagsByItem.set(row.item_id, [row.name]);
	}

	const highlightRows = db
		.query(
			`SELECT item_id, COUNT(*) AS count
			FROM highlights
			WHERE user_id = ?
			GROUP BY item_id`,
		)
		.all(userId) as { item_id: number; count: number }[];
	const highlightsByItem = new Map<number, number>();
	for (const row of highlightRows) {
		highlightsByItem.set(row.item_id, row.count);
	}

	return items.map((item) => ({
		...item,
		highlight_count: highlightsByItem.get(item.id) ?? 0,
		tags: tagsByItem.get(item.id) ?? [],
	}));
}

function shouldAutoMarkRead(progress: unknown) {
	if (!progress || typeof progress !== "object") return false;

	const value = progress as {
		kind?: unknown;
		ratio?: unknown;
		percentage?: unknown;
		page?: unknown;
		total?: unknown;
	};
	const kind = typeof value.kind === "string" ? value.kind : "";
	if (!["article", "pdf", "epub"].includes(kind)) return false;

	const ratio =
		typeof value.ratio === "number"
			? value.ratio
			: typeof value.percentage === "number"
				? value.percentage
				: typeof value.page === "number" &&
						typeof value.total === "number" &&
						value.total > 0
					? value.page / value.total
					: 0;

	return ratio >= 0.99;
}

export function registerItemRoutes(app: Hono<AppBindings>) {
	app.get("/api/items", (c) => {
		const currentUser = getCurrentUser(c);
		const tagsParam = c.req.query("tags") || "";
		const excludeTagsParam = c.req.query("exclude_tags") || "";
		const typesParam = c.req.query("types") || "";
		const cacheKey = `items:${currentUser.id}:${JSON.stringify([tagsParam, excludeTagsParam, typesParam])}`;

		return cachedJson(c, cacheKey, () => {
			const tagList = (value: string) =>
				value
					.split(",")
					.map((tag) => tag.trim())
					.filter(Boolean);
			const tags = tagList(tagsParam);
			const excludeTags = tagList(excludeTagsParam);
			const types = typesParam ? typesParam.split(",").filter(Boolean) : [];

			let query = "SELECT i.* FROM items i WHERE i.user_id = ?";
			const conditions: string[] = [];
			const params: Array<string | number> = [currentUser.id];

			if (tags.length > 0) {
				const match = tagNameMatch("t.name", tags);
				conditions.push(
					`i.id IN (
          SELECT it.item_id FROM item_tags it
          JOIN tags t ON it.tag_id = t.id
          WHERE t.user_id = ? AND ${match.sql}
        )`,
				);
				params.push(currentUser.id);
				params.push(...match.params);
			}

			if (excludeTags.length > 0) {
				const match = tagNameMatch("t.name", excludeTags);
				conditions.push(
					`i.id NOT IN (
          SELECT it.item_id FROM item_tags it
          JOIN tags t ON it.tag_id = t.id
          WHERE t.user_id = ? AND ${match.sql}
        )`,
				);
				params.push(currentUser.id);
				params.push(...match.params);
			}

			if (types.length > 0) {
				const placeholders = types.map(() => "?").join(",");
				conditions.push(`i.type IN (${placeholders})`);
				params.push(...types);
			}

			if (conditions.length > 0) {
				query += ` AND ${conditions.join(" AND ")}`;
			}

			query += " ORDER BY i.created_at DESC, i.id DESC";

			const items = db.query(query).all(...params) as ItemRow[];
			return attachTagsAndCounts(currentUser.id, items);
		});
	});

	app.get("/api/items/facets", (c) => {
		const currentUser = getCurrentUser(c);
		return cachedJson(c, `facets:${currentUser.id}`, () => {
			const rows = db
				.query("SELECT url, author FROM items WHERE user_id = ?")
				.all(currentUser.id) as { url: string; author: string }[];

			const authors = new Set<string>();
			const domains = new Set<string>();
			for (const row of rows) {
				const author = (row.author || "").trim();
				if (author) authors.add(author);
				try {
					const host = new URL(row.url).hostname
						.replace(/^www\./i, "")
						.toLowerCase();
					if (host) domains.add(host);
				} catch {
					/* ignore */
				}
			}

			return {
				authors: [...authors].sort((left, right) => left.localeCompare(right)),
				domains: [...domains].sort((left, right) => left.localeCompare(right)),
			};
		});
	});

	app.get("/api/tags", (c) => {
		const currentUser = getCurrentUser(c);
		return cachedJson(c, `tags:${currentUser.id}`, () =>
			db
				.query(
					`
          SELECT tags.name, COUNT(items.id) as count
          FROM tags
          LEFT JOIN item_tags ON tags.id = item_tags.tag_id
          LEFT JOIN items ON item_tags.item_id = items.id AND items.user_id = tags.user_id
          WHERE tags.user_id = ?
          GROUP BY tags.id
          HAVING count > 0
          ORDER BY tags.name
        `,
				)
				.all(currentUser.id),
		);
	});

	app.get("/api/preferences/saved-views", (c) => {
		const currentUser = getCurrentUser(c);
		return c.json(getUserSavedViews(currentUser.id));
	});

	app.put("/api/preferences/saved-views", async (c) => {
		const currentUser = getCurrentUser(c);
		const body = await c.req.json().catch(() => ({}));
		return c.json({
			savedViews: setUserSavedViews(currentUser.id, body?.savedViews),
		});
	});

	app.post("/api/items", async (c) => {
		const currentUser = getCurrentUser(c);
		const {
			url: rawUrl,
			title,
			author,
			type,
			tags,
			notes,
			preview_image,
			reading_time_minutes,
		} = (await readJsonObject(c)) ?? {};

		const url = canonicalItemUrl(rawUrl);
		if (!url)
			return c.json({ error: "Enter a public HTTP or HTTPS URL." }, 400);
		const duplicate = findDuplicateItem(currentUser.id, url);
		if (duplicate)
			return c.json({ id: duplicate.id, success: true, duplicate: true }, 200);
		const previewImage = normalizeStoredPreviewImage(preview_image);
		const readingTimeMinutes = Number.isInteger(reading_time_minutes)
			? Number(reading_time_minutes)
			: null;

		const itemId = db.transaction(() => {
			const result = db
				.query(
					"INSERT INTO items (user_id, url, title, author, type, notes, preview_image, reading_time_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					currentUser.id,
					url,
					text(title),
					text(author),
					savedType(url, type),
					typeof notes === "string" ? notes : "",
					previewImage,
					readingTimeMinutes,
				);
			attachTagsToItem(result.lastInsertRowid, currentUser.id, tags);
			return Number(result.lastInsertRowid);
		})();

		if (Bun.env.ARTICLE_CAPTURE_ON_SAVE !== "false")
			void enrichSavedItem(currentUser.id, itemId).catch(() => undefined);
		return c.json({ id: itemId, success: true }, 201);
	});

	app.get("/api/items/:id", (c) => {
		const currentUser = getCurrentUser(c);
		const id = c.req.param("id");
		const item = getOwnedItem(id, currentUser.id);

		if (!item) return c.json({ error: "Item not found" }, 404);
		return c.json({ ...item, tags: getItemTags(id, currentUser.id) });
	});

	app.patch("/api/items/:id", async (c) => {
		const currentUser = getCurrentUser(c);
		const id = c.req.param("id");
		const body = await readJsonObject(c);
		if (!body) return c.json(invalidBody, 400);
		const item = getOwnedItem(id, currentUser.id);

		if (!item) return c.json({ error: "Item not found" }, 404);

		db.transaction(() => {
			const updates: string[] = [];
			const values: Array<string | number> = [];

			if (body.is_read !== undefined) {
				updates.push("is_read = ?");
				values.push(body.is_read ? 1 : 0);
			}
			if (body.title !== undefined) {
				updates.push("title = ?");
				values.push(text(body.title));
			}
			if (body.author !== undefined) {
				updates.push("author = ?");
				values.push(text(body.author));
			}
			if (body.notes !== undefined) {
				updates.push("notes = ?");
				values.push(text(body.notes));
			}

			if (updates.length > 0) {
				db.query(
					`UPDATE items SET ${updates.join(", ")} WHERE id = ? AND user_id = ?`,
				).run(...values, id, currentUser.id);
			}

			if (body.tags !== undefined) {
				db.query("DELETE FROM item_tags WHERE item_id = ?").run(id);
				attachTagsToItem(id, currentUser.id, body.tags);
			}
		})();

		return c.json({ success: true });
	});

	app.patch("/api/items/:id/progress", async (c) => {
		const currentUser = getCurrentUser(c);
		const id = c.req.param("id");
		const body = await c.req.json().catch(() => ({}));
		const progress = body?.progress;

		let serialized = "";
		if (progress && typeof progress === "object") {
			try {
				serialized = JSON.stringify(progress);
			} catch {
				serialized = "";
			}
		}
		// Progress is a small position record (plus the article URL, up to 8 KB);
		// it is sent with every list load.
		if (serialized.length > 16384)
			return c.json({ error: "Progress is too large" }, 400);

		const result = db
			.query(
				"UPDATE items SET reading_progress = ?, is_read = CASE WHEN ? THEN 1 ELSE is_read END WHERE id = ? AND user_id = ?",
			)
			.run(
				serialized,
				shouldAutoMarkRead(progress) ? 1 : 0,
				id,
				currentUser.id,
			);
		if (result.changes === 0) return c.json({ error: "Item not found" }, 404);

		return c.json({ success: true });
	});

	app.put("/api/items/:id", async (c) => {
		const currentUser = getCurrentUser(c);
		const id = c.req.param("id");
		const {
			url,
			title,
			author,
			type,
			tags,
			notes,
			preview_image,
			reading_time_minutes,
		} = (await readJsonObject(c)) ?? {};
		const existingItem = getOwnedItem(id, currentUser.id);

		if (!existingItem) return c.json({ error: "Item not found" }, 404);
		if (typeof url !== "string" || !url)
			return c.json({ error: "URL is required" }, 400);

		if (!String(url).startsWith("/uploads/") && !canonicalItemUrl(url))
			return c.json({ error: "Enter an HTTP or HTTPS URL." }, 400);
		const upload = getOwnedUploadMapping(id, currentUser.id);
		if (
			String(url).startsWith("/uploads/") &&
			(!upload ||
				url !== existingItem.url ||
				url !== `/uploads/${upload.filename}`)
		) {
			return c.json({ error: "Uploaded file URL cannot be changed" }, 400);
		}

		// Clients only send the fields they edit (the web dialog has no notes
		// field), so anything left out keeps its saved value.
		const keep = (value: unknown, saved: string) =>
			value === undefined ? saved : text(value);
		const nextPreviewImage =
			normalizeStoredPreviewImage(preview_image) ||
			(url === existingItem.url ? existingItem.preview_image : "");
		const nextReadingTimeMinutes = Number.isInteger(reading_time_minutes)
			? Number(reading_time_minutes)
			: reading_time_minutes === null
				? null
				: existingItem.reading_time_minutes;

		const urlChanged = existingItem.url !== url;
		db.transaction(() => {
			if (urlChanged)
				db.query("DELETE FROM article_snapshots WHERE item_id=?").run(id);
			db.query(
				"UPDATE items SET url = ?, title = ?, author = ?, type = ?, preview_image = ?, reading_time_minutes = ?, notes = ? WHERE id = ? AND user_id = ?",
			).run(
				url,
				keep(title, existingItem.title),
				keep(author, existingItem.author),
				type === undefined ? existingItem.type : savedType(url, type),
				nextPreviewImage,
				nextReadingTimeMinutes,
				keep(notes, existingItem.notes),
				id,
				currentUser.id,
			);
			if (tags !== undefined) {
				db.query("DELETE FROM item_tags WHERE item_id = ?").run(id);
				attachTagsToItem(id, currentUser.id, tags);
			}
			if (upload && urlChanged)
				db.query("DELETE FROM uploaded_files WHERE item_id = ?").run(id);
		})();
		if (upload && urlChanged) removeUploadedFile(upload.filename);

		return c.json({ success: true });
	});

	app.post("/api/items/delete-by", async (c) => {
		const currentUser = getCurrentUser(c);
		const body = await c.req.json().catch(() => null);
		const by = typeof body?.by === "string" ? body.by.trim().toLowerCase() : "";
		const values = Array.isArray(body?.values)
			? body.values.map((value) => String(value || "").trim()).filter(Boolean)
			: typeof body?.value === "string"
				? [body.value.trim()].filter(Boolean)
				: [];
		if (values.length === 0) {
			return c.json({ error: "At least one value is required" }, 400);
		}

		let ids: number[] = [];

		if (by === "tag") {
			const match = tagNameMatch("t.name", values);
			const rows = db
				.query(
					`
            SELECT DISTINCT i.id AS id FROM items i
            INNER JOIN item_tags it ON it.item_id = i.id
            INNER JOIN tags t ON t.id = it.tag_id AND t.user_id = i.user_id
            WHERE i.user_id = ? AND ${match.sql}
          `,
				)
				.all(currentUser.id, ...match.params) as { id: number }[];
			ids = rows.map((row) => row.id);
		} else if (by === "author") {
			const normalizedValues = values.map((value) => value.toLowerCase());
			const placeholders = normalizedValues.map(() => "?").join(",");
			const rows = db
				.query(
					`SELECT id FROM items WHERE user_id = ? AND lower(trim(author)) IN (${placeholders})`,
				)
				.all(currentUser.id, ...normalizedValues) as { id: number }[];
			ids = rows.map((row) => row.id);
		} else if (by === "type") {
			const placeholders = values.map(() => "?").join(",");
			const rows = db
				.query(
					`SELECT id FROM items WHERE user_id = ? AND type IN (${placeholders})`,
				)
				.all(currentUser.id, ...values) as { id: number }[];
			ids = rows.map((row) => row.id);
		} else if (by === "domain") {
			const needles = new Set(
				values.map((value) => value.replace(/^www\./i, "").toLowerCase()),
			);
			const rows = db
				.query("SELECT id, url FROM items WHERE user_id = ?")
				.all(currentUser.id) as { id: number; url: string }[];
			ids = rows
				.filter((row) => {
					try {
						const host = new URL(row.url).hostname
							.replace(/^www\./i, "")
							.toLowerCase();
						for (const needle of needles) {
							if (host === needle || host.endsWith(`.${needle}`)) return true;
						}
						return false;
					} catch {
						return false;
					}
				})
				.map((row) => row.id);
		} else {
			return c.json({ error: "by must be tag, author, domain, or type" }, 400);
		}

		const deleteTx = db.transaction((itemIds: number[]) => {
			let deleted = 0;
			const uploads: string[] = [];
			for (const id of itemIds) {
				const filename = deleteOwnedItem(currentUser, id);
				if (filename === false) continue;
				deleted++;
				if (filename) uploads.push(filename);
			}
			return { deleted, uploads };
		});

		const { deleted, uploads } = deleteTx(ids);
		for (const filename of uploads) removeUploadedFile(filename);
		return c.json({ success: true, deleted });
	});

	app.delete("/api/items/:id", (c) => {
		const currentUser = getCurrentUser(c);
		const id = c.req.param("id");
		const numericId = Number(id);
		if (!Number.isFinite(numericId)) {
			return c.json({ error: "Item not found" }, 404);
		}
		const upload = db.transaction(() =>
			deleteOwnedItem(currentUser, numericId),
		)();
		if (upload === false) {
			return c.json({ error: "Item not found" }, 404);
		}
		if (upload) removeUploadedFile(upload);
		return c.json({ success: true });
	});

	app.get("/api/highlights", (c) => {
		const currentUser = getCurrentUser(c);
		return cachedJson(c, `highlights:${currentUser.id}`, () =>
			db
				.query(
					`SELECT h.*, i.title as item_title, i.url as item_url, i.type as item_type
         FROM highlights h
         JOIN items i ON h.item_id = i.id
         WHERE h.user_id = ? AND i.user_id = ?
         ORDER BY h.created_at DESC`,
				)
				.all(currentUser.id, currentUser.id),
		);
	});

	app.get("/api/items/:id/highlights", (c) => {
		const currentUser = getCurrentUser(c);
		const itemId = c.req.param("id");
		const item = getOwnedItem(itemId, currentUser.id);

		if (!item) return c.json({ error: "Item not found" }, 404);

		const highlights = db
			.query(
				"SELECT * FROM highlights WHERE item_id = ? AND user_id = ? ORDER BY created_at ASC",
			)
			.all(itemId, currentUser.id);
		return c.json(highlights);
	});

	app.post("/api/items/:id/highlights", async (c) => {
		const currentUser = getCurrentUser(c);
		const itemId = c.req.param("id");
		const { selected_text, note } = (await readJsonObject(c)) ?? {};

		if (typeof selected_text !== "string" || !selected_text.trim()) {
			return c.json({ error: "Selected text is required" }, 400);
		}

		const item = getOwnedItem(itemId, currentUser.id);
		if (!item) return c.json({ error: "Item not found" }, 404);

		const result = db
			.query(
				"INSERT INTO highlights (user_id, item_id, selected_text, note) VALUES (?, ?, ?, ?)",
			)
			.run(currentUser.id, itemId, selected_text, text(note));

		return c.json(
			getOwnedHighlight(result.lastInsertRowid, currentUser.id),
			201,
		);
	});

	app.patch("/api/highlights/:id", async (c) => {
		const currentUser = getCurrentUser(c);
		const id = c.req.param("id");
		const body = await readJsonObject(c);
		if (!body) return c.json(invalidBody, 400);
		const { note } = body;
		const highlight = getOwnedHighlight(id, currentUser.id);

		if (!highlight) return c.json({ error: "Highlight not found" }, 404);

		db.query("UPDATE highlights SET note = ? WHERE id = ? AND user_id = ?").run(
			text(note),
			id,
			currentUser.id,
		);

		return c.json(getOwnedHighlight(id, currentUser.id));
	});

	app.delete("/api/highlights/:id", (c) => {
		const currentUser = getCurrentUser(c);
		const id = c.req.param("id");
		const highlight = getOwnedHighlight(id, currentUser.id);

		if (!highlight) return c.json({ error: "Highlight not found" }, 404);

		db.query("DELETE FROM highlights WHERE id = ? AND user_id = ?").run(
			id,
			currentUser.id,
		);
		return c.json({ success: true });
	});
}
