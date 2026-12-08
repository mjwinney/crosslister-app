import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection } from 'mongodb';
import { clearTestMongo, startTestMongo, stopTestMongo } from '../../../test/mongo';

vi.mock('$lib/server/ebayUtils', () => ({
	getMyEbaySellingActive: vi.fn(),
	findItemsByKeywords: vi.fn(),
	relistEbayItemsWithPriceChange: vi.fn()
}));

await startTestMongo();
const { getMyEbaySellingActive } = await import('$lib/server/ebayUtils');
const { beginActiveInventorySync, continueActiveInventorySync, getActiveInventory } = await import('$lib/server/activeInventory');
const database = await import('$lib/server/DatabaseUtils');
const { load } = await import('./+page.server');
const { POST } = await import('./sync/+server');
const active = vi.mocked(getMyEbaySellingActive);
const USER = 'user-1';
const locals = { session: { userId: USER }, ebayAccessToken: 'test' } as App.Locals;

function activeResponse(items: object[], totalPages: number, total: number, nextCursor?: string | null) {
	return {
		status: 200,
		data: {
			GetMyeBaySellingResponse: {
				ActiveList: {
					ItemArray: { Item: items },
					PaginationResult: { TotalNumberOfPages: totalPages, TotalNumberOfEntries: total },
					NextCursor: nextCursor === undefined ? (totalPages > 1 && items.length === 200 ? '1' : null) : nextCursor
				}
			}
		}
	};
}

const regularItems = Array.from({ length: 200 }, (_, index) => ({
	ItemID: `item-${index}`,
	Title: `Shirt ${index}`,
	ListingDetails: { StartTime: '2026-06-01T00:00:00Z' },
	Metadata: { originalListedAt: '2026-06-01T00:00:00Z' }
}));
const relisted = {
	ItemID: 'relisted',
	Title: 'Relisted jacket',
	ListingDetails: { StartTime: '2026-12-01T00:00:00Z' },
	Metadata: { originalListedAt: '2025-01-01T00:00:00Z' }
};

beforeEach(() => vi.resetAllMocks());
afterEach(async () => {
	const connection = await database.connectToDatabase();
	await Promise.all([
		connection.db!.collection('ebay_active_inventory').deleteMany({}),
		connection.db!.collection('ebay_active_inventory_sync').deleteMany({}),
		clearTestMongo()
	]);
});
afterAll(stopTestMongo);

async function seedSnapshot() {
	active.mockResolvedValueOnce(activeResponse(regularItems, 2, 201));
	active.mockResolvedValueOnce(activeResponse([relisted], 2, 201));
	await beginActiveInventorySync(USER);
	await continueActiveInventorySync(USER, locals);
	return continueActiveInventorySync(USER, locals);
}

describe('active inventory snapshot', () => {
	it('passes opaque cursors through all four pages before publishing 650 items', async () => {
		const makePage = (start: number, count: number) => Array.from({ length: count }, (_, index) => ({
			ItemID: `item-${start + index}`, Title: `Item ${start + index}`,
			ListingDetails: { StartTime: '2026-06-01T00:00:00Z' }
		}));
		active.mockResolvedValueOnce(activeResponse(makePage(0, 200), 4, 650, 'cursor-one'))
			.mockResolvedValueOnce(activeResponse(makePage(200, 200), 4, 650, 'cursor-two'))
			.mockResolvedValueOnce(activeResponse(makePage(400, 200), 4, 650, 'cursor-three'))
			.mockResolvedValueOnce(activeResponse(makePage(600, 50), 4, 650, null));
		await beginActiveInventorySync(USER);
		for (let page = 1; page <= 4; page++) {
			expect((await continueActiveInventorySync(USER, locals)).status).toBe(page === 4 ? 'complete' : 'in_progress');
		}
		expect(active).toHaveBeenNthCalledWith(2, locals, 2, 200, { value: 'cursor-one', index: 1, total: 650, totalPages: 4 });
		expect(active).toHaveBeenNthCalledWith(3, locals, 3, 200, { value: 'cursor-two', index: 2, total: 650, totalPages: 4 });
		expect(active).toHaveBeenNthCalledWith(4, locals, 4, 200, { value: 'cursor-three', index: 3, total: 650, totalPages: 4 });
		expect((await getActiveInventory(USER, 1, 'oldest', '')).totalItems).toBe(650);
	});

	it('rejects a repeated cursor rather than publishing an incomplete snapshot', async () => {
		active.mockResolvedValueOnce(activeResponse(regularItems, 3, 401, 'same-cursor'))
			.mockResolvedValueOnce(activeResponse(regularItems, 3, 401, 'same-cursor'));
		await beginActiveInventorySync(USER);
		await continueActiveInventorySync(USER, locals);
		await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('inconsistent active inventory pagination');
		expect((await getActiveInventory(USER, 1, 'oldest', '')).hasSnapshot).toBe(false);
	});

	it('publishes the snapshot only after the initial sync completes and sorts across pages without eBay calls', async () => {
		active.mockResolvedValueOnce(activeResponse(regularItems, 2, 201));
		active.mockResolvedValueOnce(activeResponse([relisted], 2, 201));
		await beginActiveInventorySync(USER);
		expect((await continueActiveInventorySync(USER, locals)).status).toBe('in_progress');
		expect((await getActiveInventory(USER, 1, 'oldest', '')).hasSnapshot).toBe(false);
		expect((await continueActiveInventorySync(USER, locals)).status).toBe('complete');
		expect(active).toHaveBeenLastCalledWith(locals, 2, 200, { value: '1', index: 1, total: 201, totalPages: 2 });
		active.mockClear();

		const oldest = await getActiveInventory(USER, 1, 'oldest', '');
		expect(oldest.normalizedItems[0].itemId).toBe('relisted');
		expect(oldest.totalItems).toBe(201);
		expect(oldest.totalNumberOfPages).toBe(11);
		const newestLastPage = await getActiveInventory(USER, 11, 'newest', '');
		expect(newestLastPage.normalizedItems.map((item) => item.itemId)).toEqual(['relisted']);
		expect(active).not.toHaveBeenCalled();
	});

	it('searches and sorts the saved inventory without accessing another user’s data or eBay', async () => {
		await seedSnapshot();
		active.mockClear();
		const result = await getActiveInventory(USER, 1, 'oldest', 'relisted jacket');
		expect(result.normalizedItems.map((item) => item.itemId)).toEqual(['relisted']);
		expect((await getActiveInventory('other-user', 1, 'oldest', '')).totalItems).toBe(0);
		expect(active).not.toHaveBeenCalled();
	});

	it('stores listing details in metadata rather than the published snapshot', async () => {
		const item = {
			...relisted,
			SellingStatus: { CurrentPrice: 24.5 },
			PictureDetails: { GalleryURL: 'thumbnail', PictureURL: ['full-image'] },
			ConditionDisplayName: 'Used',
			PrimaryCategory: { CategoryName: 'Clothing' },
			Description: 'A jacket'
		};
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse([item], 1, 1));
		await continueActiveInventorySync(USER, locals);
		const connection = await database.connectToDatabase();
		const snapshot = await connection.db!.collection('ebay_active_inventory').findOne({ userId: USER });
		expect(snapshot).not.toHaveProperty('title');
		expect(snapshot).not.toHaveProperty('price');
		expect(snapshot).not.toHaveProperty('imageUrl');
		expect(snapshot).not.toHaveProperty('condition');
		expect(snapshot).not.toHaveProperty('category');
		expect(snapshot).not.toHaveProperty('description');
		expect((await connection.db!.collection('ebayitemmetadatas').findOne({ userId: USER, itemId: 'relisted' }))?.listing)
			.toMatchObject({ title: 'Relisted jacket', currentPrice: '24.5', thumbnailURL: 'thumbnail', pictureURL: 'full-image', condition: 'Used', category: 'Clothing', description: 'A jacket' });
		expect((await getActiveInventory(USER, 1, 'oldest', '')).normalizedItems[0]).toMatchObject({
			title: 'Relisted jacket', price: '24.5', imageUrl: 'thumbnail', condition: 'Used', category: 'Clothing', description: 'A jacket'
		});
	});

	it('preserves a saved condition when eBay does not return one during refresh', async () => {
		const connection = await database.connectToDatabase();
		await connection.db!.collection('ebayitemmetadatas').insertOne({
			userId: USER, itemId: 'relisted', listing: { condition: 'Used' }
		});
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse([relisted], 1, 1));
		expect((await continueActiveInventorySync(USER, locals)).status).toBe('complete');
		expect((await getActiveInventory(USER, 1, 'oldest', '')).normalizedItems[0].condition).toBe('Used');
	});

	it('searches metadata before pagination without matching another user’s metadata', async () => {
		const items = Array.from({ length: 41 }, (_, index) => ({
			ItemID: `match-${String(index).padStart(2, '0')}`,
			Title: `Blue shirt ${index}`,
			Metadata: { originalListedAt: '2025-01-01T00:00:00Z' }
		}));
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse(items, 1, items.length));
		await continueActiveInventorySync(USER, locals);
		const connection = await database.connectToDatabase();
		await connection.db!.collection('ebayitemmetadatas').insertOne({
			userId: 'other-user', itemId: 'match-00', listing: { title: 'Secret phrase' }
		});
		const page = await getActiveInventory(USER, 3, 'oldest', 'shirt blue');
		expect(page.totalItems).toBe(41);
		expect(page.totalNumberOfPages).toBe(3);
		expect(page.normalizedItems.map((item) => item.itemId)).toEqual(['match-40']);
		expect((await getActiveInventory(USER, 1, 'oldest', 'secret')).totalItems).toBe(0);
		expect((await getActiveInventory(USER, 1, 'oldest', 'shirt.*')).totalItems).toBe(0);
	});

	it('reads and searches legacy snapshot details until a successful refresh replaces them', async () => {
		const connection = await database.connectToDatabase();
		await connection.db!.collection('ebay_active_inventory_sync').insertOne({ userId: USER, activeGeneration: 'legacy' });
		await connection.db!.collection('ebay_active_inventory').insertOne({
			userId: USER, generation: 'legacy', itemId: 'legacy-item',
			title: 'Legacy jacket', price: '15', imageUrl: 'legacy-image',
			condition: 'Used', category: 'Clothing', description: 'Legacy description',
			sortDate: new Date('2025-01-01T00:00:00Z'), dateMissing: false
		});
		await connection.db!.collection('ebayitemmetadatas').insertOne({
			userId: USER, itemId: 'legacy-item', listing: { title: 'New title', currentPrice: '99' }
		});
		expect((await getActiveInventory(USER, 1, 'oldest', 'legacy jacket')).normalizedItems[0]).toMatchObject({
			title: 'Legacy jacket', price: '15', imageUrl: 'legacy-image', condition: 'Used', category: 'Clothing', description: 'Legacy description'
		});
		expect((await getActiveInventory(USER, 1, 'oldest', 'new title')).totalItems).toBe(0);
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse([{ ItemID: 'legacy-item', Title: 'Refreshed jacket' }], 1, 1));
		await continueActiveInventorySync(USER, locals);
		expect(await connection.db!.collection('ebay_active_inventory').countDocuments({ userId: USER, title: { $exists: true } })).toBe(0);
		expect((await getActiveInventory(USER, 1, 'oldest', 'refreshed')).totalItems).toBe(1);
	});

	it('puts listings with no known date last in either direction', async () => {
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse([regularItems[0], relisted, { ItemID: 'unknown' }], 1, 3));
		await continueActiveInventorySync(USER, locals);
		expect((await getActiveInventory(USER, 1, 'oldest', '')).normalizedItems.map((item) => item.itemId))
			.toEqual(['relisted', 'item-0', 'unknown']);
		expect((await getActiveInventory(USER, 1, 'newest', '')).normalizedItems.map((item) => item.itemId))
			.toEqual(['item-0', 'relisted', 'unknown']);
	});

	it('keeps the previous snapshot when refresh fails and lets the user retry', async () => {
		await seedSnapshot();
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce({ status: 500, message: 'eBay error' });
		await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('Failed to retrieve active eBay listings');
		const saved = await getActiveInventory(USER, 1, 'oldest', '');
		expect(saved.hasSnapshot).toBe(true);
		expect(saved.syncInProgress).toBe(false);
		expect(saved.totalItems).toBe(201);
		await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('interrupted');
		expect((await beginActiveInventorySync(USER)).status).toBe('in_progress');
	});

	it('removes obsolete snapshots after repeated refreshes without touching another user', async () => {
		await seedSnapshot();
		const connection = await database.connectToDatabase();
		const items = connection.db!.collection('ebay_active_inventory');
		await items.insertMany([
			{ userId: USER, generation: 'old-generation', itemId: 'stale' },
			{ userId: 'other-user', generation: 'other-generation', itemId: 'other' }
		]);

		for (let i = 0; i < 2; i++) {
			await beginActiveInventorySync(USER);
			active.mockResolvedValueOnce(activeResponse([regularItems[0], relisted], 1, 2));
			expect((await continueActiveInventorySync(USER, locals)).status).toBe('complete');
			expect(await items.countDocuments({ userId: USER })).toBe(2);
		}
		expect(await items.countDocuments({ userId: 'other-user' })).toBe(1);
	});

	it('removes an incomplete refresh while retaining the last successful snapshot', async () => {
		await seedSnapshot();
		const connection = await database.connectToDatabase();
		const items = connection.db!.collection('ebay_active_inventory');
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse(regularItems, 2, 201));
		await continueActiveInventorySync(USER, locals);
		active.mockResolvedValueOnce({ status: 500, message: 'eBay error' });
		await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('Failed to retrieve');
		expect(await items.countDocuments({ userId: USER })).toBe(201);
		expect((await getActiveInventory(USER, 1, 'oldest', '')).totalItems).toBe(201);
	});

	it('keeps published membership if a refresh fails after updating metadata', async () => {
		await seedSnapshot();
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse(
			[{ ...regularItems[0], Title: 'Updated shirt', SellingStatus: { CurrentPrice: 42 } }, ...regularItems.slice(1)],
			2, 201
		));
		await continueActiveInventorySync(USER, locals);
		active.mockResolvedValueOnce({ status: 500, message: 'eBay error' });
		await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('Failed to retrieve');
		const result = await getActiveInventory(USER, 1, 'newest', 'updated shirt');
		expect(result.normalizedItems).toHaveLength(1);
		expect(result.normalizedItems[0]).toMatchObject({ itemId: 'item-0', title: 'Updated shirt', price: '42' });
		expect((await getActiveInventory(USER, 1, 'oldest', '')).totalItems).toBe(201);
	});

	it('retries a page read if a refresh replaces and removes its snapshot during the read', async () => {
		await seedSnapshot();
		const countDocuments = Collection.prototype.countDocuments;
		let started = false;
		const countSpy = vi.spyOn(Collection.prototype, 'countDocuments').mockImplementation(async function (this: Collection, filter, options) {
			if (!started && this.collectionName === 'ebay_active_inventory') {
				started = true;
				await beginActiveInventorySync(USER);
				active.mockResolvedValueOnce(activeResponse([relisted], 1, 1));
				await continueActiveInventorySync(USER, locals);
			}
			return countDocuments.call(this, filter, options);
		});
		try {
			const result = await getActiveInventory(USER, 1, 'oldest', '');
			expect(result.totalItems).toBe(1);
			expect(result.normalizedItems.map((item) => item.itemId)).toEqual(['relisted']);
		} finally {
			countSpy.mockRestore();
		}
	});

	it('preserves a newer sync that starts while old generations are being cleaned up', async () => {
		await seedSnapshot();
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse([relisted], 1, 1));
		const distinct = Collection.prototype.distinct;
		let started = false;
		const distinctSpy = vi.spyOn(Collection.prototype, 'distinct').mockImplementation(async function (this: Collection, key, filter, options) {
			if (!started && this.collectionName === 'ebay_active_inventory') {
				started = true;
				await beginActiveInventorySync(USER);
				active.mockResolvedValueOnce(activeResponse(regularItems, 2, 201));
				expect((await continueActiveInventorySync(USER, locals)).status).toBe('in_progress');
			}
			return distinct.call(this, key, filter, options);
		});
		try {
			expect((await continueActiveInventorySync(USER, locals)).status).toBe('complete');
		} finally {
			distinctSpy.mockRestore();
		}
		active.mockResolvedValueOnce(activeResponse([relisted], 2, 201));
		expect((await continueActiveInventorySync(USER, locals)).status).toBe('complete');
		expect((await getActiveInventory(USER, 1, 'oldest', '')).totalItems).toBe(201);
	});

	it('reports cleanup failures without losing the newly published snapshot', async () => {
		await seedSnapshot();
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse([relisted], 1, 1));
		const deleteSpy = vi.spyOn(Collection.prototype, 'deleteMany').mockRejectedValueOnce(new Error('database unavailable'));
		try {
			await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('Inventory synced, but old inventory records could not be removed');
		} finally {
			deleteSpy.mockRestore();
		}
		const result = await getActiveInventory(USER, 1, 'oldest', '');
		expect(result.totalItems).toBe(1);
		expect(result.normalizedItems[0].itemId).toBe('relisted');
	});

	it('shows current saved metadata and keeps the original sort date when an item is automatically relisted', async () => {
		await seedSnapshot();
		await database.updateEbayMetadata(USER, 'relisted', {
			originalListedAt: new Date('2025-01-01T00:00:00Z'), purchasePrice: 12
		}, true);
		await database.replaceEbayItemId(USER, 'relisted', 'replacement', new Date('2026-12-01T00:00:00Z'), 19);
		const result = await getActiveInventory(USER, 1, 'oldest', '');
		expect(result.normalizedItems[0]).toMatchObject({
			itemId: 'replacement', price: '19', metadata: { purchasePrice: 12 }
		});
		const connection = await database.connectToDatabase();
		expect(await connection.db!.collection('ebay_active_inventory').findOne({ userId: USER, itemId: 'replacement' })).not.toHaveProperty('price');
		expect((await connection.db!.collection('ebayitemmetadatas').findOne({ userId: USER, itemId: 'replacement' }))?.listing.currentPrice).toBe('19');
	});

	it('updates the displayed price for a relisted legacy snapshot', async () => {
		const connection = await database.connectToDatabase();
		await connection.db!.collection('ebay_active_inventory_sync').insertOne({ userId: USER, activeGeneration: 'legacy' });
		await connection.db!.collection('ebay_active_inventory').insertOne({
			userId: USER, generation: 'legacy', itemId: 'old', title: 'Old listing', price: '10',
			sortDate: new Date('2025-01-01T00:00:00Z'), dateMissing: false
		});
		await connection.db!.collection('ebayitemmetadatas').insertOne({ userId: USER, itemId: 'old' });
		expect(await database.replaceEbayItemId(USER, 'old', 'new', undefined, 12)).toBe(database.StatusCodes.OK);
		expect((await getActiveInventory(USER, 1, 'oldest', '')).normalizedItems[0]).toMatchObject({ itemId: 'new', price: '12' });
	});

	it('does not publish an incomplete or invalid eBay response', async () => {
		await seedSnapshot();
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce({ status: 200, data: {} });
		await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('complete active inventory');
		expect((await getActiveInventory(USER, 1, 'newest', '')).totalItems).toBe(201);
	});

	it('allows a verified empty inventory and refuses eBay’s 25,000-item limit', async () => {
		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse([], 0, 0));
		expect((await continueActiveInventorySync(USER, locals)).status).toBe('complete');
		expect((await getActiveInventory(USER, 1, 'newest', '')).hasSnapshot).toBe(true);

		await beginActiveInventorySync(USER);
		active.mockResolvedValueOnce(activeResponse(regularItems, 125, 25000));
		await expect(continueActiveInventorySync(USER, locals)).rejects.toThrow('25,000-item limit');
		expect((await getActiveInventory(USER, 1, 'newest', '')).totalItems).toBe(0);
	});

	it('prevents concurrent requests from fetching the same page twice', async () => {
		await beginActiveInventorySync(USER);
		let resolveResponse!: (result: ReturnType<typeof activeResponse>) => void;
		active.mockImplementationOnce(() => new Promise((resolve) => { resolveResponse = resolve; }));
		const first = continueActiveInventorySync(USER, locals);
		await vi.waitFor(() => expect(active).toHaveBeenCalledOnce());
		expect((await continueActiveInventorySync(USER, locals)).status).toBe('busy');
		resolveResponse(activeResponse([], 0, 0));
		expect((await first).status).toBe('complete');
		expect(active).toHaveBeenCalledOnce();
	});

	it('requires the signed-in user and valid actions on the sync endpoint', async () => {
		const request = new Request('http://localhost/auth/active-items/sync', {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start' })
		});
		const unauthenticated = await POST({ request, locals: {} } as Parameters<typeof POST>[0]);
		expect(unauthenticated.status).toBe(401);
		const invalid = await POST({
			request: new Request('http://localhost/auth/active-items/sync', {
				method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'other' })
			}),
			locals
		} as Parameters<typeof POST>[0]);
		expect(invalid.status).toBe(400);
		expect(active).not.toHaveBeenCalled();
	});

	it('tracks query parameters through SvelteKit’s load URL', async () => {
		await seedSnapshot();
		const url = new URL('http://localhost/auth/active-items?sort=oldest&page=1');
		const get = vi.spyOn(url.searchParams, 'get');
		const result = await load({ url, locals } as Parameters<typeof load>[0]);
		expect(result.post.normalizedItems[0].itemId).toBe('relisted');
		expect(get.mock.calls.map(([key]) => key)).toEqual(expect.arrayContaining(['sort', 'page', 'search']));
	});
});
