import { randomUUID } from 'node:crypto';
import type { Collection, Document, Filter } from 'mongodb';
import { connectToDatabase, getEbayMetadataForItems, type MetaDataModel } from './DatabaseUtils';
import { getMyEbaySellingActive } from './ebayUtils';

type SnapshotItem = {
	userId: string;
	generation: string;
	itemId: string;
	title?: string;
	price?: string;
	imageUrl?: string;
	condition?: string;
	category?: string;
	description?: string;
	relistBlockedReason?: string | null;
	sortDate: Date | null;
	dateMissing: boolean;
	expiresAt?: Date;
};

type EbayActiveItem = {
	ItemID?: string | number;
	Title?: string;
	SellingStatus?: { CurrentPrice?: string | number };
	StartPrice?: string | number;
	PictureDetails?: { GalleryURL?: string; PictureURL?: string | string[] };
	PictureURL?: string | string[];
	GalleryURL?: string;
	ConditionDisplayName?: string;
	Condition?: { DisplayName?: string };
	PrimaryCategory?: { CategoryName?: string; CategoryID?: string | number };
	Description?: string;
	ShortDescription?: string;
	ListingDetails?: { StartTime?: string };
	relistBlockedReason?: string | null;
	Metadata?: MetaDataModel;
};

type SyncProgress = {
	generation: string;
	nextPage: number;
	nextCursor?: string | null;
	totalPages: number | null;
	totalItems: number | null;
	startedAt: Date;
	updatedAt: Date;
	leaseUntil: Date;
	leaseId: string | null;
};

type InventoryState = {
	userId: string;
	activeGeneration?: string;
	syncedAt?: Date;
	sync?: SyncProgress;
	lastSyncFailed?: boolean;
};

export type InventorySyncResult = {
	status: 'in_progress' | 'complete' | 'busy';
	page: number;
	totalPages: number | null;
	syncedAt: string | null;
};

export class InventorySyncError extends Error {}

const PAGE_SIZE = 200;
const LEASE_MS = 5 * 60 * 1000;
const OLD_SNAPSHOT_LIFETIME_MS = 24 * 60 * 60 * 1000;
const ABANDONED_SYNC_MS = 30 * 60 * 1000;
let indexesReady: Promise<void> | undefined;

async function collections(): Promise<{ items: Collection<SnapshotItem>; states: Collection<InventoryState>; metadata: Collection<Document> }> {
	const connection = await connectToDatabase();
	if (!connection.db) throw new Error('No database connection available');
	const items = connection.db.collection<SnapshotItem>('ebay_active_inventory');
	const states = connection.db.collection<InventoryState>('ebay_active_inventory_sync');
	const metadata = connection.db.collection('ebayitemmetadatas');
	if (!indexesReady) {
		indexesReady = Promise.all([
			states.createIndex({ userId: 1 }, { unique: true }),
			items.createIndex({ userId: 1, generation: 1, itemId: 1 }, { unique: true }),
			items.createIndex({ userId: 1, generation: 1, dateMissing: 1, sortDate: 1, itemId: 1 }),
			items.createIndex({ userId: 1, generation: 1, dateMissing: 1, sortDate: -1, itemId: 1 }),
			items.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
		]).then(() => undefined).catch((cause) => {
			indexesReady = undefined;
			throw cause;
		});
	}
	await indexesReady;
	return { items, states, metadata };
}

function syncResult(state: InventoryState, status: InventorySyncResult['status']): InventorySyncResult {
	return {
		status,
		page: state.sync ? Math.max(0, state.sync.nextPage - 1) : 0,
		totalPages: state.sync?.totalPages ?? null,
		syncedAt: state.syncedAt?.toISOString() ?? null
	};
}

async function removeObsoleteSnapshots(userId: string, items: Collection<SnapshotItem>, states: Collection<InventoryState>) {
	// List candidates before checking state: a sync started afterward must not be deleted.
	const generations = await items.distinct('generation', { userId });
	const state = await states.findOne({ userId });
	if (!state?.activeGeneration) throw new Error('Cannot clean up inventory without an active snapshot');
	const obsolete = generations.filter((generation) =>
		generation !== state.activeGeneration && generation !== state.sync?.generation
	);
	if (obsolete.length) await items.deleteMany({ userId, generation: { $in: obsolete } });
}

export async function beginActiveInventorySync(userId: string): Promise<InventorySyncResult> {
	const { states } = await collections();
	await states.updateOne({ userId }, { $setOnInsert: { userId } }, { upsert: true });
	const now = new Date();
	await states.updateOne(
		{ userId, 'sync.updatedAt': { $lt: new Date(now.getTime() - ABANDONED_SYNC_MS) }, 'sync.leaseUntil': { $lte: now } },
		{ $unset: { sync: '' } }
	);
	await states.updateOne(
		{ userId, sync: { $exists: false } },
		{
			$set: { sync: { generation: randomUUID(), nextPage: 1, totalPages: null, totalItems: null, startedAt: now, updatedAt: now, leaseUntil: new Date(0), leaseId: null } },
			$unset: { lastSyncFailed: '' }
		}
	);
	const state = await states.findOne({ userId });
	if (!state?.sync) throw new InventorySyncError('Could not start the inventory sync');
	return syncResult(state, 'in_progress');
}

function normalizedSnapshotItem(userId: string, generation: string, item: EbayActiveItem): SnapshotItem {
	const itemId = String(item.ItemID ?? '');
	if (!itemId) throw new InventorySyncError('An active eBay listing is missing its item ID');
	const rawDate = item.Metadata?.originalListedAt ?? item.Metadata?.listedTime ?? item.ListingDetails?.StartTime;
	const parsedDate = rawDate == null ? null : new Date(rawDate);
	const sortDate = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null;
	return {
		userId, generation, itemId,
		relistBlockedReason: item.relistBlockedReason ?? null,
		sortDate,
		dateMissing: sortDate === null,
		expiresAt: new Date(Date.now() + OLD_SNAPSHOT_LIFETIME_MS)
	};
}

export async function continueActiveInventorySync(userId: string, locals: App.Locals): Promise<InventorySyncResult> {
	const { items, states, metadata } = await collections();
	const now = new Date();
	const leaseId = randomUUID();
	const claimed = await states.findOneAndUpdate(
		{ userId, 'sync.nextPage': { $exists: true }, 'sync.leaseUntil': { $lte: now } },
		{ $set: { 'sync.leaseId': leaseId, 'sync.leaseUntil': new Date(now.getTime() + LEASE_MS) } },
		{ returnDocument: 'after' }
	);
	if (!claimed?.sync) {
		const state = await states.findOne({ userId });
		if (!state) throw new InventorySyncError('Inventory sync has not been started');
		if (!state.sync) {
			if (state.lastSyncFailed || !state.activeGeneration) throw new InventorySyncError('Inventory sync was interrupted. Please retry.');
			return syncResult(state, 'complete');
		}
		return syncResult(state, 'busy');
	}

	const sync = claimed.sync;
	try {
		if (sync.nextPage > 1 && (!sync.nextCursor || sync.totalItems == null || sync.totalPages == null)) {
			throw new InventorySyncError('Inventory sync pagination is incomplete. Please retry.');
		}
		const cursor = sync.nextPage > 1 && sync.nextCursor && sync.totalItems != null && sync.totalPages != null
			? { value: sync.nextCursor, index: sync.nextPage - 1, total: sync.totalItems, totalPages: sync.totalPages }
			: undefined;
		const response = await getMyEbaySellingActive(locals, sync.nextPage, PAGE_SIZE, cursor);
		if (response.status !== 200 || !('data' in response)) {
			throw new InventorySyncError('Failed to retrieve active eBay listings. Check your eBay connection and try again.');
		}
		const activeList = response.data.GetMyeBaySellingResponse?.ActiveList;
		if (!activeList?.PaginationResult) {
			throw new InventorySyncError('eBay did not return a complete active inventory response. Please retry.');
		}
		const rawItems = activeList?.ItemArray?.Item;
		const pageItems: EbayActiveItem[] = rawItems == null ? [] : Array.isArray(rawItems) ? rawItems : [rawItems];
		const pageCount = Number(activeList.PaginationResult.TotalNumberOfPages);
		const itemCount = Number(activeList.PaginationResult.TotalNumberOfEntries);
		if (!Number.isInteger(pageCount) || pageCount < 0 || !Number.isInteger(itemCount) || itemCount < 0) {
			throw new InventorySyncError('eBay returned invalid active-list pagination');
		}
		if (itemCount >= 25000) throw new InventorySyncError('The active inventory cannot be fully synced because eBay reached its 25,000-item limit');
		if (sync.nextPage > 1 && (pageCount !== sync.totalPages || itemCount !== sync.totalItems || pageItems.length === 0)) {
			throw new InventorySyncError('The active inventory changed during sync. Please retry.');
		}
		const lastPage = sync.nextPage >= pageCount;
		if ((!lastPage && (typeof activeList.NextCursor !== 'string' || !activeList.NextCursor ||
			activeList.NextCursor === sync.nextCursor)) || (lastPage && activeList.NextCursor)) {
			throw new InventorySyncError('eBay returned inconsistent active inventory pagination. Please retry.');
		}

		const snapshotItems = pageItems.map((item) => normalizedSnapshotItem(userId, sync.generation, item));
		if (snapshotItems.length) {
			await metadata.bulkWrite(pageItems.map((item, index) => {
				const snapshot = snapshotItems[index];
				const picture = item.PictureDetails?.PictureURL ?? item.PictureURL ?? item.GalleryURL ?? item.PictureDetails?.GalleryURL;
				const pictureURL = Array.isArray(picture) ? picture[0] : picture;
				const thumbnail = item.PictureDetails?.GalleryURL ?? item.PictureDetails?.PictureURL ?? item.GalleryURL;
				const thumbnailURL = Array.isArray(thumbnail) ? thumbnail[0] : thumbnail;
				const condition = item.ConditionDisplayName ?? item.Condition?.DisplayName;
				const category = item.PrimaryCategory?.CategoryName ?? item.PrimaryCategory?.CategoryID;
				const description = item.Description ?? item.ShortDescription;
				return {
					updateOne: {
						filter: { userId, itemId: snapshot.itemId },
						update: {
							$set: {
								'listing.title': String(item.Title ?? ''),
								...(pictureURL ? { 'listing.pictureURL': pictureURL } : {}),
								'listing.thumbnailURL': thumbnailURL ?? '',
								'listing.currentPrice': String(item.SellingStatus?.CurrentPrice ?? item.StartPrice ?? '0.00'),
								...(condition != null ? { 'listing.condition': condition } : {}),
								'listing.category': category != null ? String(category) : '',
								'listing.description': description ?? ''
							},
							$setOnInsert: {
								createdAt: new Date(),
								...(snapshot.sortDate ? { originalListedAt: snapshot.sortDate } : {})
							}
						},
						upsert: true
					}
				};
			}));
			await items.bulkWrite(snapshotItems.map((item) => ({
				replaceOne: { filter: { userId, generation: sync.generation, itemId: item.itemId }, replacement: item, upsert: true }
			})));
		}
		if (lastPage) {
			const count = await items.countDocuments({ userId, generation: sync.generation });
			if (count !== itemCount) throw new InventorySyncError('The active inventory changed during sync. Please retry.');
			await items.updateMany({ userId, generation: sync.generation }, { $unset: { expiresAt: '' } });
			const completedAt = new Date();
			const completed = await states.findOneAndUpdate(
				{ userId, 'sync.generation': sync.generation, 'sync.nextPage': sync.nextPage, 'sync.leaseId': leaseId },
				{ $set: { activeGeneration: sync.generation, syncedAt: completedAt }, $unset: { sync: '' } },
				{ returnDocument: 'after' }
			);
			if (!completed) throw new InventorySyncError('The inventory sync lease expired. Please retry.');
			try {
				if (claimed.activeGeneration && claimed.activeGeneration !== sync.generation) {
					await items.updateMany(
						{ userId, generation: claimed.activeGeneration },
						{ $set: { expiresAt: new Date(completedAt.getTime() + OLD_SNAPSHOT_LIFETIME_MS) } }
					);
				}
				await removeObsoleteSnapshots(userId, items, states);
			} catch (cleanupError) {
				console.error('Failed to remove obsolete active inventory snapshots:', cleanupError);
				throw new InventorySyncError('Inventory synced, but old inventory records could not be removed. Please retry.');
			}
			return { status: 'complete', page: pageCount, totalPages: pageCount, syncedAt: completedAt.toISOString() };
		}
		const advanced = await states.findOneAndUpdate(
			{ userId, 'sync.generation': sync.generation, 'sync.nextPage': sync.nextPage, 'sync.leaseId': leaseId },
			{ $set: { 'sync.nextPage': sync.nextPage + 1, 'sync.nextCursor': activeList.NextCursor, 'sync.totalPages': pageCount, 'sync.totalItems': itemCount, 'sync.updatedAt': new Date(), 'sync.leaseUntil': new Date(0), 'sync.leaseId': null } },
			{ returnDocument: 'after' }
		);
		if (!advanced) throw new InventorySyncError('The inventory sync lease expired. Please retry.');
		return syncResult(advanced, 'in_progress');
	} catch (cause) {
		const abandoned = await states.updateOne(
			{ userId, 'sync.generation': sync.generation, 'sync.leaseId': leaseId },
			{ $set: { lastSyncFailed: true }, $unset: { sync: '' } }
		);
		if (abandoned.modifiedCount) {
			try {
				await items.deleteMany({ userId, generation: sync.generation });
			} catch (cleanupError) {
				console.error('Failed to remove an incomplete active inventory snapshot:', cleanupError);
				try {
					await items.updateMany(
						{ userId, generation: sync.generation },
						{ $set: { expiresAt: new Date(Date.now() + OLD_SNAPSHOT_LIFETIME_MS) } }
					);
				} catch (expiryError) {
					console.error('Failed to schedule cleanup of an incomplete active inventory snapshot:', expiryError);
				}
			}
		}
		throw cause;
	}
}

export async function getActiveInventory(userId: string, page: number, sortOrder: 'newest' | 'oldest', search: string) {
	const { items, states } = await collections();
	const terms = search.trim().split(/\s+/).filter(Boolean);
	for (let attempt = 0; attempt < 3; attempt++) {
		const state = await states.findOne({ userId });
		const base = {
			hasSnapshot: Boolean(state?.activeGeneration),
			syncedAt: state?.syncedAt?.toISOString() ?? null,
			syncInProgress: Boolean(state?.sync)
		};
		if (!state?.activeGeneration) return { ...base, normalizedItems: [], totalItems: 0, totalNumberOfPages: 1 };

		const filter: Filter<SnapshotItem> = { userId, generation: state.activeGeneration };
		const sort = { dateMissing: 1, sortDate: sortOrder === 'oldest' ? 1 : -1, itemId: 1 } as const;
		let totalItems: number;
		let snapshot: SnapshotItem[];
		if (terms.length) {
			const [result] = await items.aggregate<{ count: { value: number }[]; snapshot: SnapshotItem[] }>([
				{ $match: filter },
				{ $sort: sort },
				{ $lookup: {
					from: 'ebayitemmetadatas',
					let: { itemId: '$itemId', userId: '$userId' },
					pipeline: [
						{ $match: { $expr: { $and: [
							{ $eq: ['$itemId', '$$itemId'] }, { $eq: ['$userId', '$$userId'] }
						] } } },
						{ $project: { 'listing.title': 1, title: 1 } }
					],
					as: 'matchedMetadata'
				} },
				{ $set: { searchTitle: { $ifNull: [
					'$title', { $ifNull: [
						{ $arrayElemAt: ['$matchedMetadata.listing.title', 0] },
						{ $ifNull: [{ $arrayElemAt: ['$matchedMetadata.title', 0] }, ''] }
					] }
				] } } },
				{ $match: { $and: terms.map((term) => ({
					searchTitle: { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' }
				})) } },
				{ $facet: {
					count: [{ $count: 'value' }],
					snapshot: [{ $skip: (page - 1) * 20 }, { $limit: 20 }]
				} }
			]).toArray();
			totalItems = result.count[0]?.value ?? 0;
			snapshot = result.snapshot;
		} else {
			[totalItems, snapshot] = await Promise.all([
				items.countDocuments(filter),
				items.find(filter).sort(sort).skip((page - 1) * 20).limit(20).toArray()
			]);
		}
		const latestState = await states.findOne({ userId });
		if (latestState?.activeGeneration !== state.activeGeneration) continue;

		const metadata = await getEbayMetadataForItems(userId, snapshot.map((item) => item.itemId));
		const normalizedItems = snapshot.map((item) => {
			const details = metadata.get(item.itemId);
			if (!details && item.title === undefined) {
				throw new Error(`Missing eBay metadata for active inventory item ${item.itemId}`);
			}
			return {
				itemId: item.itemId,
				title: item.title ?? details?.title ?? '',
				price: item.price ?? details?.listingPrice ?? '0.00',
				imageUrl: item.imageUrl ?? details?.listingThumbnailURL ?? details?.pictureURL ?? '',
				condition: item.condition ?? details?.listingCondition,
				category: item.category ?? details?.listingCategory,
				description: item.description ?? details?.listingDescription ?? '',
				relistBlockedReason: item.relistBlockedReason ?? null,
				metadata: details ?? {}
			};
		});
		return { ...base, normalizedItems, totalItems, totalNumberOfPages: Math.max(1, Math.ceil(totalItems / 20)) };
	}
	throw new Error('Active inventory changed repeatedly while loading. Please retry.');
}
