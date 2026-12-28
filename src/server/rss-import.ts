import { db } from "../db";
import {
	detectType,
	readResponseText,
	withRemoteResponse,
} from "./content-utils";
import { canonicalItemUrl, findDuplicateItem } from "./article-store";
import { attachTagsToItem } from "./item-store";
import {
	type ParsedFeed,
	type ParsedFeedItem,
	parseRssFeed,
} from "./rss-parser";

export type RssSubscriptionRow = {
	id: number;
	user_id: number;
	title: string;
	feed_url: string;
	site_url: string;
	last_checked_at: string | null;
	created_at: string;
};

type RssImportResult = {
	imported: number;
	skipped: number;
	feedTitle: string;
	siteUrl: string;
};

const DEFAULT_RSS_TAGS = ["Newsletter", "rss"];

async function fetchFeed(feedUrl: string): Promise<ParsedFeed> {
	const feed = await withRemoteResponse(
		feedUrl,
		{
			allowPrivate:
				Bun.env.RSS_ALLOW_PRIVATE_HOSTS?.trim().toLowerCase() === "true",
			timeoutMs: 15000,
			headers: { "User-Agent": "ReadingListRSS/1.0" },
		},
		async (response, finalUrl) => {
			if (!response.ok) {
				throw new Error(`Feed returned HTTP ${response.status}`);
			}
			const xml = await readResponseText(response, 5 * 1024 * 1024);
			if (!/<(?:rss|channel|feed|rdf:RDF)(?:\s|>)/i.test(xml)) {
				throw new Error("URL did not return an RSS or Atom feed");
			}
			return parseRssFeed(xml, finalUrl);
		},
	);
	if (!feed) throw new Error("Feed URL is not allowed");
	return feed;
}

function seenEntryExists(subscriptionId: number, externalId: string): boolean {
	return !!db
		.query(
			"SELECT external_id FROM rss_subscription_seen WHERE subscription_id = ? AND external_id = ? LIMIT 1",
		)
		.get(subscriptionId, externalId);
}

export async function initializeRssSubscription(
	subscription: RssSubscriptionRow,
): Promise<{ feedTitle: string; siteUrl: string; seen: number }> {
	const feed = await fetchFeed(subscription.feed_url);
	const initSeen = db.transaction(() => {
		const insertSeen = db.query(
			"INSERT OR IGNORE INTO rss_subscription_seen (subscription_id, external_id, published_at) VALUES (?, ?, ?)",
		);
		for (const feedItem of feed.items) {
			insertSeen.run(
				subscription.id,
				feedItem.externalId,
				feedItem.publishedAt,
			);
		}
		db.query(
			"UPDATE rss_subscriptions SET title = COALESCE(NULLIF(title, ''), ?), site_url = COALESCE(NULLIF(site_url, ''), ?), last_checked_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?",
		).run(feed.title, feed.siteUrl, subscription.id, subscription.user_id);
	});
	initSeen();
	return {
		feedTitle: feed.title,
		siteUrl: feed.siteUrl,
		seen: feed.items.length,
	};
}

export async function importRssSubscription(
	subscription: RssSubscriptionRow,
): Promise<RssImportResult> {
	const feed = await fetchFeed(subscription.feed_url);
	let imported = 0;
	let skipped = 0;

	const insertSeen = db.query(
		"INSERT OR IGNORE INTO rss_subscription_seen (subscription_id, external_id, published_at) VALUES (?, ?, ?)",
	);
	const insertItem = db.query(
		"INSERT INTO items (user_id, url, title, author, type) VALUES (?, ?, ?, ?, ?)",
	);
	const importItem = (feedItem: ParsedFeedItem) => {
		insertSeen.run(subscription.id, feedItem.externalId, feedItem.publishedAt);
		// Feeds often append tracking parameters; skip links already saved.
		const url = canonicalItemUrl(feedItem.url);
		if (!url || findDuplicateItem(subscription.user_id, url)) return false;

		const result = insertItem.run(
			subscription.user_id,
			url,
			feedItem.title,
			feedItem.author,
			detectType(url),
		);
		attachTagsToItem(
			result.lastInsertRowid,
			subscription.user_id,
			DEFAULT_RSS_TAGS,
		);
		return true;
	};

	db.transaction(() => {
		for (const feedItem of feed.items) {
			if (seenEntryExists(subscription.id, feedItem.externalId)) {
				skipped += 1;
				continue;
			}
			if (importItem(feedItem)) {
				imported += 1;
			} else {
				skipped += 1;
			}
		}
	})();

	db.query(
		"UPDATE rss_subscriptions SET title = COALESCE(NULLIF(title, ''), ?), site_url = COALESCE(NULLIF(site_url, ''), ?), last_checked_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?",
	).run(feed.title, feed.siteUrl, subscription.id, subscription.user_id);

	return { imported, skipped, feedTitle: feed.title, siteUrl: feed.siteUrl };
}

/** Refreshes one user's feeds, or everyone's when no user is given. */
export async function importAllRssSubscriptions(userId?: number) {
	const subscriptions = (
		userId === undefined
			? db.query("SELECT * FROM rss_subscriptions ORDER BY id").all()
			: db
					.query(
						"SELECT * FROM rss_subscriptions WHERE user_id = ? ORDER BY id",
					)
					.all(userId)
	) as RssSubscriptionRow[];
	const results = [];
	for (const subscription of subscriptions) {
		try {
			results.push({
				subscription_id: subscription.id,
				ok: true,
				...(await importRssSubscription(subscription)),
			});
		} catch (error) {
			results.push({
				subscription_id: subscription.id,
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return results;
}

/**
 * Refreshes every feed last checked more than `minutes` ago. Feeds still being
 * added have no check time yet, so their creation time counts instead.
 */
export async function refreshDueFeeds(minutes: number) {
	const due = db
		.query(
			`SELECT * FROM rss_subscriptions
			 WHERE COALESCE(last_checked_at, created_at) <= datetime('now', ?)
			 ORDER BY id`,
		)
		.all(`-${minutes} minutes`) as RssSubscriptionRow[];
	const markChecked = db.query(
		"UPDATE rss_subscriptions SET last_checked_at = CURRENT_TIMESTAMP WHERE id = ?",
	);
	let imported = 0;
	for (const subscription of due) {
		// Marked before fetching, so a broken feed waits its turn like the rest.
		markChecked.run(subscription.id);
		try {
			imported += (await importRssSubscription(subscription)).imported;
		} catch (error) {
			console.warn(
				`Feed #${subscription.id} could not be refreshed:`,
				error instanceof Error ? error.message : error,
			);
		}
	}
	return { checked: due.length, imported };
}

const DAILY_MINUTES = 24 * 60;

/** Keeps feeds fresh while the server runs. RSS_REFRESH_MINUTES=0 turns it off. */
export function startFeedRefresh() {
	const configured = Number(
		Bun.env.RSS_REFRESH_MINUTES?.trim() || DAILY_MINUTES,
	);
	const minutes = Number.isFinite(configured) ? configured : DAILY_MINUTES;
	if (minutes <= 0) return;
	let running = false;
	setInterval(async () => {
		if (running) return;
		running = true;
		try {
			await refreshDueFeeds(minutes);
		} catch (error) {
			console.error("Feed refresh failed:", error);
		} finally {
			running = false;
		}
	}, 60_000);
}
