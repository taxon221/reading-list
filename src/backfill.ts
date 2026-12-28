import { db, initDb } from "./db";
import {
	fetchRemoteMetadata,
	normalizeStoredPreviewImage,
} from "./server/content-utils";

type ItemRow = {
	id: number;
	url: string;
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
	updateSql: string;
	extractValue: (
		metadata: Awaited<ReturnType<typeof fetchRemoteMetadata>>,
	) => string | number | null;
};

const MODES: Record<string, BackfillMode> = {
	"preview-images": {
		label: "preview images",
		emptyMessage: "No items need preview-image backfill.",
		selectSql: `
			SELECT id, url
			FROM items
			WHERE TRIM(preview_image) = ''
				AND (url LIKE 'http://%' OR url LIKE 'https://%')
			ORDER BY id ASC
			LIMIT ?
		`,
		updateSql: "UPDATE items SET preview_image = ? WHERE id = ?",
		extractValue(metadata) {
			const previewImage = normalizeStoredPreviewImage(metadata?.image);
			return previewImage || null;
		},
	},
	"reading-times": {
		label: "reading times",
		emptyMessage: "No items need reading-time backfill.",
		selectSql: `
			SELECT id, url
			FROM items
			WHERE type = 'article'
				AND reading_time_minutes IS NULL
				AND (url LIKE 'http://%' OR url LIKE 'https://%')
			ORDER BY id ASC
			LIMIT ?
		`,
		updateSql: "UPDATE items SET reading_time_minutes = ? WHERE id = ?",
		extractValue(metadata) {
			const minutes = Number(metadata?.reading_time_minutes);
			return Number.isInteger(minutes) && minutes > 0 ? minutes : null;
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
	updateStmt: ReturnType<typeof db.query>,
	stats: BackfillStats,
) {
	for (const item of items) {
		stats.scanned += 1;

		try {
			const metadata = await fetchRemoteMetadata(item.url);
			const value = mode.extractValue(metadata);
			if (value === null) {
				stats.unchanged += 1;
			} else {
				updateStmt.run(value, item.id);
				stats.updated += 1;
			}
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

	const updateStmt = db.query(mode.updateSql);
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

	await Promise.all(
		buckets.map((bucket) => runWorker(bucket, mode, updateStmt, stats)),
	);

	console.log(JSON.stringify(stats, null, 2));
}

await main();
