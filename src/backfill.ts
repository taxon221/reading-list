import { db, initDb } from "./db";
import { fillItemDetails, saveArticle } from "./server/article-store";
import {
	fetchRemoteMetadata,
	normalizeStoredPreviewImage,
} from "./server/content-utils";

type ItemRow = {
	id: number;
	user_id: number;
	url: string;
	title: string;
	author: string;
};

type BackfillStats = {
	scanned: number;
	updated: number;
	unchanged: number;
	failed: number;
};

type BackfillMode = {
	label: string;
	emptyMessage: string;
	selectSql: string;
	/** Returns whether the item changed. */
	update: (item: ItemRow) => Promise<boolean>;
};

const MODES: Record<string, BackfillMode> = {
	details: {
		label: "missing titles and authors",
		emptyMessage: "Every item has a title and author.",
		selectSql: `
			SELECT id, user_id, url, title, author
			FROM items
			WHERE (author = '' OR author LIKE 'http%://%'
				OR author LIKE 'published on %' OR author = 'Follow the author'
				OR author LIKE 'Contributors to Wikimedia%'
				OR title = '' OR title = url
				OR url LIKE '%//' || title || '/%' OR url LIKE '%//www.' || title || '/%')
				AND (url LIKE 'http://%' OR url LIKE 'https://%')
			ORDER BY created_at DESC, id DESC
			LIMIT ?
		`,
		update: fillItemDetails,
	},
	"preview-images": {
		label: "preview images",
		emptyMessage: "No items need preview-image backfill.",
		selectSql: `
			SELECT id, user_id, url, title, author
			FROM items
			WHERE TRIM(preview_image) = ''
				AND (url LIKE 'http://%' OR url LIKE 'https://%')
			ORDER BY id ASC
			LIMIT ?
		`,
		async update(item) {
			const metadata = await fetchRemoteMetadata(item.url);
			const previewImage = normalizeStoredPreviewImage(metadata?.image);
			if (!previewImage) return false;
			db.query("UPDATE items SET preview_image = ? WHERE id = ?").run(
				previewImage,
				item.id,
			);
			return true;
		},
	},
	"reading-times": {
		label: "reading times",
		emptyMessage: "No items need reading-time backfill.",
		selectSql: `
			SELECT id, user_id, url, title, author
			FROM items
			WHERE type = 'article'
				AND reading_time_minutes IS NULL
				AND (url LIKE 'http://%' OR url LIKE 'https://%')
			ORDER BY id ASC
			LIMIT ?
		`,
		async update(item) {
			const metadata = await fetchRemoteMetadata(item.url);
			const minutes = Number(metadata?.reading_time_minutes);
			if (!Number.isInteger(minutes) || minutes <= 0) return false;
			db.query("UPDATE items SET reading_time_minutes = ? WHERE id = ?").run(
				minutes,
				item.id,
			);
			return true;
		},
	},
	articles: {
		label: "saved article copies",
		emptyMessage: "Every article already has a saved copy.",
		selectSql: `
			SELECT i.id, i.user_id, i.url, i.title, i.author
			FROM items i
			LEFT JOIN article_snapshots s ON s.item_id = i.id AND s.url = i.url
			WHERE i.type = 'article'
				AND s.item_id IS NULL
				AND (i.url LIKE 'http://%' OR i.url LIKE 'https://%')
			ORDER BY i.created_at DESC, i.id DESC
			LIMIT ?
		`,
		async update(item) {
			return Boolean(await saveArticle(item.user_id, item.id));
		},
	},
};

function readNumericFlag(name: string, fallback: number): number {
	const arg = Bun.argv.find((value) => value.startsWith(`--${name}=`));
	const parsed = Number(arg?.split("=")[1] || "");
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function runWorker(
	items: ItemRow[],
	mode: BackfillMode,
	stats: BackfillStats,
) {
	for (const item of items) {
		stats.scanned += 1;

		try {
			if (await mode.update(item)) stats.updated += 1;
			else stats.unchanged += 1;
		} catch {
			stats.failed += 1;
		}

		if (stats.scanned % 25 === 0) {
			console.log(
				`progress scanned=${stats.scanned} updated=${stats.updated} unchanged=${stats.unchanged} failed=${stats.failed}`,
			);
		}
	}
}

async function main() {
	const modeKey = Bun.argv[2] || "";
	const mode = MODES[modeKey];
	if (!mode) {
		console.error(
			`Usage: bun run src/backfill.ts <${Object.keys(MODES).join("|")}> [--limit=N] [--concurrency=N]`,
		);
		process.exit(1);
	}

	initDb();

	const limit = readNumericFlag("limit", Number.MAX_SAFE_INTEGER);
	const concurrency = readNumericFlag("concurrency", 6);
	const items = db.query(mode.selectSql).all(limit) as ItemRow[];

	if (items.length === 0) {
		console.log(mode.emptyMessage);
		return;
	}

	const workerCount = Math.min(concurrency, items.length);
	const buckets = Array.from({ length: workerCount }, () => [] as ItemRow[]);
	for (const [index, item] of items.entries()) {
		buckets[index % workerCount].push(item);
	}

	const stats: BackfillStats = {
		scanned: 0,
		updated: 0,
		unchanged: 0,
		failed: 0,
	};

	console.log(
		`Backfilling ${mode.label} for ${items.length} items with concurrency ${workerCount}...`,
	);

	await Promise.all(buckets.map((bucket) => runWorker(bucket, mode, stats)));

	console.log(JSON.stringify(stats, null, 2));
}

await main();
