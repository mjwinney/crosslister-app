import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MongoClient, ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startTestMongo, stopTestMongo } from '../../test/mongo';
import { sellerListingsResponse } from '../../test/sellerListing';
import { env } from '$env/dynamic/private';
import { buildReportLines, getEbayReportProfit } from '$lib/reports';

await startTestMongo();
const database = await import('./DatabaseUtils');
const {
	getMyEbayOrders,
	getMyEbayOrdersDates,
	getMyEbaySellingActive,
	syncEbayOrdersForRange,
	buildTransactionLedger
} = await import('./ebayUtils');
const { migrateEbayItems } = await import('./migrate-ebay-items.mjs');
const client = new MongoClient(process.env.TEST_MONGODB_URI!);
const execFileAsync = promisify(execFile);
const userId = 'user-1';
const listedTime = new Date('2026-01-02T00:00:00Z');
const soldTime = new Date('2026-02-02T00:00:00Z');
const from = new Date('2026-02-01T00:00:00Z');
const to = new Date('2026-02-28T00:00:00Z');

function fulfillmentOrder(
	orderId: string,
	itemIds: string[],
	options: { soldPrice?: string; shipping?: string; paidTime?: string; buyerId?: string } = {}
) {
	const paidTime = options.paidTime ?? soldTime.toISOString();
	return {
		orderId,
		creationDate: paidTime,
		orderPaymentStatus: 'PAID',
		buyer: options.buyerId ? { legacyUserId: options.buyerId } : undefined,
		paymentSummary: { payments: [{ paymentStatus: 'PAID', paymentDate: paidTime }] },
		pricingSummary: { deliveryCost: { value: options.shipping ?? '4' } },
		lineItems: itemIds.map((itemId) => ({
			legacyItemId: itemId,
			title: 'Sold listing',
			lineItemCost: { value: options.soldPrice ?? '20' }
		}))
	};
}

function fulfillmentOrdersResponse(orders: ReturnType<typeof fulfillmentOrder>[], total = orders.length) {
	return Response.json({ total, orders });
}

const isListingLookup = (init?: RequestInit) => String(init?.body).includes('sellerListings(');

function listingLookupResponse(
	init: RequestInit | undefined,
	{ title, picture, startAt }: { title?: string; picture?: string; startAt?: string } = {}
) {
	const listingId: string = JSON.parse(String(init?.body)).variables.input.listings[0].listingId;
	return Response.json(sellerListingsResponse({
		listingId,
		sellerProduct: { title, images: picture ? [{ ebayImageUrl: picture }] : [] },
		listingTerms: { lifecycleTerms: { startAt } }
	}));
}

beforeAll(async () => {
	await client.connect();
	await database.connectToDatabase();
});
afterEach(async () => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	delete env.EBAY_ORDER_TRACE_ITEM_ID;
	await client.db().dropDatabase();
});
afterAll(async () => {
	await client.close();
	await stopTestMongo();
});

describe('eBay reauthorization flag', () => {
	it('preserves the flag during refresh and clears it only when requested', async () => {
		expect(await database.updateEbayToken({
			userId, accessToken: 'access', refreshToken: 'refresh', expiresIn: 7200, sellerUsername: 'seller'
		})).toBe(database.StatusCodes.OK);
		await client.db().collection('ebaytokens').updateOne({ userId }, { $unset: { reauthorizationRequired: '' } });
		expect(await database.getEbayTokensFromDB(userId)).toMatchObject({
			status: 'success', data: { reauthorizationRequired: false }
		});
		await client.db().collection('ebaytokens').updateOne({ userId }, { $set: { reauthorizationRequired: true } });
		expect(await database.updateEbayToken({ userId, accessToken: 'refreshed' })).toBe(database.StatusCodes.OK);
		const flagged = await database.getEbayTokensFromDB(userId);
		expect(flagged).toMatchObject({ status: 'success', data: { reauthorizationRequired: true, sellerUsername: 'seller' } });
		expect(await database.updateEbayToken({ userId, reauthorizationRequired: false })).toBe(database.StatusCodes.OK);
		expect(await database.getEbayTokensFromDB(userId)).toMatchObject({
			status: 'success', data: { reauthorizationRequired: false, sellerUsername: 'seller' }
		});
	});
});

describe('sold page order trace', () => {
	it('logs only the selected item and financial fields when tracing is enabled', async () => {
		env.EBAY_ORDER_TRACE_ITEM_ID = '147655690984';
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', ['147655690984'], {
					soldPrice: '42.99', buyerId: 'private-buyer'
				})]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init, { startAt: '2026-01-02T00:00:00Z' });
			return Response.json({ total: 1, transactions: [{
				transactionType: 'REFUND', bookingEntry: 'DEBIT', amount: { value: '42.99', currency: 'USD' },
				buyer: 'private-buyer'
			}] });
		});
		vi.stubGlobal('fetch', fetchMock);
		const result = await getMyEbayOrders({ ebayAccessToken: 'test-token', session: { userId } } as App.Locals, 1);
		expect(result.status).toBe(200);
		const orderCall = fetchMock.mock.calls.find(([url]) => url.includes('/sell/fulfillment/v1/order'));
		expect(orderCall).toBeDefined();
		const [orderUrl, orderInit] = orderCall!;
		const requestUrl = new URL(orderUrl);
		expect(requestUrl.searchParams.get('filter')).toContain('creationdate:[');
		expect(requestUrl.searchParams.get('limit')).toBe('20');
		expect(requestUrl.searchParams.get('offset')).toBe('0');
		expect(orderInit?.method).toBe('GET');
		expect(new Headers(orderInit?.headers).get('Authorization')).toBe('Bearer test-token');
		expect(log).toHaveBeenCalledWith('[eBay order trace] Checking item 147655690984 on Sold page 1.');
		const traceCall = log.mock.calls.find((args) => args[0] === '[eBay order trace]');
		expect(traceCall).toBeDefined();
		const trace = String(traceCall?.[1]);
		expect(JSON.parse(trace)).toMatchObject({
			itemId: '147655690984',
			order: { orderId: 'order-1' },
			finance: { status: 200, total: 1, transactions: [{ transactionType: 'REFUND', bookingEntry: 'DEBIT' }] }
		});
		expect(trace).not.toContain('private-buyer');
		expect(trace).not.toContain('test-token');
	});

	it('does not log financial details when tracing is disabled', async () => {
		env.EBAY_ORDER_TRACE_ITEM_ID = '';
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', ['12345'])]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init);
			return Response.json({ transactions: [] });
		}));
		expect((await getMyEbayOrders({ ebayAccessToken: 'test-token', session: { userId } } as App.Locals, 1)).status).toBe(200);
		expect(log.mock.calls.some((args) => String(args[0]).startsWith('[eBay order trace]'))).toBe(false);
	});
});

describe('eBay item migration', () => {
	it('runs the CLI for one user, embeds data, preserves reports, and is repeatable', async () => {
		const db = client.db();
		const items = db.collection('ebayitemmetadatas');
		const active = db.collection('ebayactiveitems');
		const sold = db.collection('ebaysolditems');
		await items.insertMany([
			{ userId, itemId: 'item-1', title: 'Old title', listedTime, soldTime, soldPrice: 0, feePrice: 4, finalShippingCost: -2, purchasePrice: 8, purchaseLocation: 'shop', relistEnabled: true },
			{ userId: 'user-2', itemId: 'item-1', title: 'Other user', soldTime, soldPrice: 99 }
		]);
		await active.insertMany([
			{ userId, itemId: 'item-1', StartTime: listedTime },
			{ userId, itemId: 'active-only', StartTime: listedTime },
			{ userId: 'user-2', itemId: 'item-1', StartTime: listedTime }
		]);
		await sold.insertOne({ userId, itemId: 'item-1', shippingLabelCost: 6 });
		const before = await database.getEbaySoldItemsForReport(userId, from, to);
		const env = { ...process.env, MONGODB_URI: process.env.TEST_MONGODB_URI };
		await execFileAsync(process.execPath, ['scripts\\migrate-ebay-items.mjs', userId], { env });

		expect(await items.findOne({ userId, itemId: 'item-1' })).toMatchObject({
			listing: { title: 'Old title', listedTime },
			sold: { soldTime, soldPrice: 0, feePrice: 4, finalShippingCost: -2, shippingLabelCost: 6 },
			purchasePrice: 8, purchaseLocation: 'shop', relistEnabled: true
		});
		const migrated = await items.findOne({ userId, itemId: 'item-1' });
		expect(migrated).not.toHaveProperty('title');
		expect(migrated).not.toHaveProperty('soldPrice');
		expect(await items.findOne({ userId, itemId: 'active-only' })).toMatchObject({ listing: { listedTime } });
		expect(await active.countDocuments({ userId })).toBe(0);
		expect(await sold.countDocuments({ userId })).toBe(0);
		expect(await items.findOne({ userId: 'user-2', itemId: 'item-1' })).toMatchObject({ title: 'Other user', soldPrice: 99 });
		expect(await active.countDocuments({ userId: 'user-2' })).toBe(1);
		expect(await database.getEbaySoldItemsForReport(userId, from, to)).toEqual(before);
		expect(await migrateEbayItems(db, userId)).toEqual({ metadataCount: 2, activeCount: 0, soldCount: 0, issues: [] });
		expect(await items.findOne({ userId, itemId: 'item-1' })).toEqual(migrated);
	});

	it('keeps embedded values while skipping an unidentifiable legacy record', async () => {
		const db = client.db();
		const items = db.collection('ebayitemmetadatas');
		await items.insertOne({ userId, itemId: 'item-1', title: 'old', soldPrice: 5, listing: { title: 'new' }, sold: { soldPrice: 0 } });
		await db.collection('ebaysolditems').insertOne({ userId, StartTime: listedTime });
		const result = await migrateEbayItems(db, userId);
		expect(result.issues).toMatchObject([{ collection: 'ebaysolditems', reason: 'Invalid itemId (missing); cannot safely determine the item ID' }]);
		expect(await items.findOne({ userId, itemId: 'item-1' })).toMatchObject({ listing: { title: 'new' }, sold: { soldPrice: 0 } });
		expect(await db.collection('ebaysolditems').countDocuments({ userId })).toBe(1);
		await db.collection('ebaysolditems').deleteMany({ userId });
		await migrateEbayItems(db, userId);
		expect(await items.findOne({ userId, itemId: 'item-1' })).toMatchObject({ listing: { title: 'new' }, sold: { soldPrice: 0 } });
	});

	it('migrates historical string _id records and associates their active and sold data', async () => {
		const db = client.db();
		const legacy = db.collection<{ _id: string; userId: string; title: string; soldTime: Date; soldPrice: number }>('ebayitemmetadatas');
		await legacy.insertMany([
			{ _id: '12345', userId, title: 'Historical item', soldTime, soldPrice: 20 },
			{ _id: '67890', userId, title: 'Another item', soldTime, soldPrice: 30 }
		]);
		await db.collection('ebayactiveitems').insertOne({ userId, itemId: '12345', StartTime: listedTime });
		await db.collection('ebaysolditems').insertOne({ userId, itemId: '12345', feePrice: 2 });

		const env = { ...process.env, MONGODB_URI: process.env.TEST_MONGODB_URI };
		await execFileAsync(process.execPath, ['scripts\\migrate-ebay-items.mjs', userId], { env });
		expect(await legacy.findOne({ _id: '12345' })).toMatchObject({
			itemId: '12345', listing: { title: 'Historical item', listedTime }, sold: { soldTime, soldPrice: 20, feePrice: 2 }
		});
		expect(await database.getEbayMetadata(userId, '12345')).toMatchObject({ ok: true, data: { soldPrice: 20, feePrice: 2 } });
		expect(await db.collection('ebayitemmetadatas').findOne({ itemId: '67890', userId })).toMatchObject({
			listing: { title: 'Another item' }, sold: { soldPrice: 30 }
		});
		expect(await db.collection('ebayactiveitems').countDocuments({ userId })).toBe(0);
		expect(await db.collection('ebaysolditems').countDocuments({ userId })).toBe(0);
		await expect(migrateEbayItems(db, userId)).resolves.toMatchObject({ metadataCount: 2, activeCount: 0, soldCount: 0 });
	});

	it('skips collisions and related records while migrating unrelated items', async () => {
		const db = client.db();
		const legacy = db.collection<{ _id: string; userId: string; title: string }>('ebayitemmetadatas');
		await legacy.insertOne({ _id: '12345', userId, title: 'Historical' });
		await db.collection('ebayitemmetadatas').insertOne({ userId, itemId: '12345', title: 'Current' });
		await db.collection('ebayitemmetadatas').insertOne({ userId, itemId: 'safe', title: 'Safe' });
		await db.collection('ebayactiveitems').insertOne({ userId, itemId: '12345', StartTime: listedTime });
		const result = await migrateEbayItems(db, userId);
		expect(result.issues).toHaveLength(3);
		expect(result.issues.every((issue) => issue.reason.includes('Duplicate records'))).toBe(true);
		expect(await legacy.findOne({ _id: '12345' })).toMatchObject({ title: 'Historical' });
		expect(await db.collection('ebayitemmetadatas').findOne({ userId, itemId: '12345' })).toMatchObject({ title: 'Current' });
		expect(await db.collection('ebayactiveitems').countDocuments({ userId, itemId: '12345' })).toBe(1);
		expect(await db.collection('ebayitemmetadatas').findOne({ userId, itemId: 'safe' })).toMatchObject({ listing: { title: 'Safe' } });
	});

	it('reports null item IDs through the CLI and continues migrating valid records', async () => {
		const db = client.db();
		const items = db.collection('ebayitemmetadatas');
		const invalid = await items.insertOne({ userId, itemId: null, title: 'No item ID' });
		await items.insertOne({ userId, itemId: 'valid', title: 'Valid item' });
		await db.collection('ebayactiveitems').insertOne({ userId, itemId: 'valid', StartTime: listedTime });
		const env = { ...process.env, MONGODB_URI: process.env.TEST_MONGODB_URI };
		await expect(execFileAsync(process.execPath, ['scripts\\migrate-ebay-items.mjs', userId], { env })).rejects.toMatchObject({
			code: 1, stderr: expect.stringContaining(`_id=${invalid.insertedId}: Invalid itemId (null)`)
		});
		expect(await items.findOne({ _id: invalid.insertedId })).toMatchObject({ itemId: null, title: 'No item ID' });
		expect(await items.findOne({ userId, itemId: 'valid' })).toMatchObject({ listing: { title: 'Valid item', listedTime } });
		expect(await db.collection('ebayactiveitems').countDocuments({ userId })).toBe(0);
	});

	it('does not delete legacy records with unsupported fields', async () => {
		const db = client.db();
		await db.collection('ebayitemmetadatas').insertMany([
			{ userId, itemId: 'item-1', title: 'Blocked' },
			{ userId, itemId: 'item-2', title: 'Allowed' }
		]);
		await db.collection('ebayactiveitems').insertOne({ userId, itemId: 'item-1', StartTime: listedTime, customData: 'keep' });
		const result = await migrateEbayItems(db, userId);
		expect(result.issues).toHaveLength(2);
		expect(result.issues[1]).toMatchObject({ reason: 'Unsupported fields: customData' });
		expect(await db.collection('ebayactiveitems').countDocuments({ userId })).toBe(1);
		expect(await db.collection('ebayitemmetadatas').findOne({ userId, itemId: 'item-1' })).toMatchObject({ title: 'Blocked' });
		expect(await db.collection('ebayitemmetadatas').findOne({ userId, itemId: 'item-2' })).toMatchObject({ listing: { title: 'Allowed' } });
	});

	it('distinguishes a string _id from an ObjectId with the same text', async () => {
		const db = client.db();
		const id = new ObjectId();
		await db.collection('ebayitemmetadatas').insertOne({ _id: id, userId, itemId: null, title: 'Invalid' });
		const legacy = db.collection<{ _id: string; userId: string; title: string }>('ebayitemmetadatas');
		await legacy.insertOne({ _id: id.toHexString(), userId, title: 'Valid' });
		const result = await migrateEbayItems(db, userId);
		expect(result.issues).toHaveLength(1);
		expect(await legacy.findOne({ _id: id.toHexString() })).toMatchObject({ itemId: id.toHexString(), listing: { title: 'Valid' } });
		expect(await db.collection('ebayitemmetadatas').findOne({ _id: id })).toMatchObject({ itemId: null, title: 'Invalid' });
	});

	it('continues after an individual database write fails and leaves related records untouched', async () => {
		const db = client.db();
		await db.createCollection('ebayitemmetadatas', { validator: { $expr: { $ne: ['$itemId', 'bad'] } } });
		const items = db.collection('ebayitemmetadatas');
		await items.insertOne({ userId, itemId: 'bad', title: 'Bad' }, { bypassDocumentValidation: true });
		await items.insertOne({ userId, itemId: 'good', title: 'Good' });
		await db.collection('ebayactiveitems').insertMany([
			{ userId, itemId: 'bad', StartTime: listedTime },
			{ userId, itemId: 'good', StartTime: listedTime }
		]);

		const result = await migrateEbayItems(db, userId);
		expect(result.issues).toHaveLength(2);
		expect(result.issues[0]).toMatchObject({ collection: 'ebayitemmetadatas', itemId: 'bad' });
		expect(result.issues[1]).toMatchObject({ collection: 'ebayactiveitems', itemId: 'bad', reason: expect.stringContaining('Previous migration failure') });
		expect(await items.findOne({ userId, itemId: 'bad' })).toMatchObject({ title: 'Bad' });
		expect(await db.collection('ebayactiveitems').countDocuments({ userId, itemId: 'bad' })).toBe(1);
		expect(await items.findOne({ userId, itemId: 'good' })).toMatchObject({ listing: { title: 'Good', listedTime } });
		expect(await db.collection('ebayactiveitems').countDocuments({ userId, itemId: 'good' })).toBe(0);
	});

	it('preserves the active start time when legacy metadata has an older listing date', async () => {
		const db = client.db();
		const older = new Date('2025-01-01T00:00:00Z');
		await db.collection('ebayitemmetadatas').insertOne({ userId, itemId: 'item-1', listedTime: older });
		await db.collection('ebayactiveitems').insertOne({ userId, itemId: 'item-1', StartTime: listedTime });
		expect(await database.getEbayListingStart(userId, 'item-1')).toEqual(listedTime);
		await migrateEbayItems(db, userId);
		expect(await database.getEbayListingStart(userId, 'item-1')).toEqual(listedTime);
	});

	it('refuses duplicate legacy records rather than discarding a sale', async () => {
		const db = client.db();
		await db.collection('ebaysolditems').insertMany([
			{ userId, itemId: 'item-1', soldPrice: 3 },
			{ userId, itemId: 'item-1', soldPrice: 7 }
		]);
		const result = await migrateEbayItems(db, userId);
		expect(result.issues).toHaveLength(2);
		expect(result.issues.every((issue) => issue.reason.includes('Duplicate records'))).toBe(true);
		expect(await db.collection('ebaysolditems').countDocuments({ userId })).toBe(2);
		expect(await db.collection('ebayitemmetadatas').countDocuments({ userId })).toBe(0);
	});
});

describe('embedded eBay data', () => {
	it('preserves relist dates when listing search needs the start-time fallback', async () => {
		const originalListedAt = new Date('2024-01-01T00:00:00Z');
		const currentListedAt = new Date('2025-01-01T00:00:00Z');
		const relistAt = new Date('2027-01-01T00:00:00Z');
		await client.db().collection('ebayitemmetadatas').insertOne({
			userId, itemId: '12345', originalListedAt, currentListedAt, relistAt
		});
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({ data: { sellerListingSearch: { activeListings: {
				__typename: 'SellerListings',
				listings: [{ listingId: '12345', listing: {
					listingId: '12345', sellerProduct: { title: 'Listing' },
					listingTerms: { listingFormat: 'FIXED_PRICE', lifecycleTerms: { startAt: null } },
					items: [{ itemTerms: { availability: { quantitySold: 0 }, pricingTerms: { fixedPrice: { original: { value: '12.50' } } } } }]
				} }],
				pagination: { totalElements: 1, totalPages: 1, nextCursor: null }
			} } } }))
			.mockResolvedValueOnce(Response.json(sellerListingsResponse({
				listingId: '12345', listingTerms: { lifecycleTerms: { startAt: '2026-01-02T00:00:00Z' } }
			})));
		vi.stubGlobal('fetch', fetchMock);
		expect((await getMyEbaySellingActive({ ebayAccessToken: 'test-token', session: { userId } } as App.Locals)).status).toBe(200);
		expect(await client.db().collection('ebayitemmetadatas').findOne({ userId, itemId: '12345' })).toMatchObject({
			originalListedAt, currentListedAt, relistAt, listing: { listedTime }
		});
		expect(String(fetchMock.mock.calls[1][1].body)).toContain('sellerListings(');
	});

	it('stores active listings from eBay using a string item ID and gallery image', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json({
			data: { sellerListingSearch: { activeListings: {
				__typename: 'SellerListings',
				listings: [{ listingId: '12345', listing: {
					listingId: '12345',
					sellerProduct: { title: 'Listing', images: [{ ebayImageUrl: 'https://example.test/image.jpg' }] },
					listingTerms: { listingFormat: 'FIXED_PRICE', lifecycleTerms: { startAt: '2026-01-02T00:00:00Z' } },
					items: [{ itemTerms: { availability: { quantitySold: 0 }, pricingTerms: { fixedPrice: { original: { value: '12.50' } } } } }]
				} }],
				pagination: { totalElements: 1, totalPages: 1, nextCursor: null }
			} } }
		})));
		const locals = { ebayAccessToken: 'test-token', session: { userId } } as App.Locals;
		expect((await getMyEbaySellingActive(locals)).status).toBe(200);
		expect(await client.db().collection('ebayitemmetadatas').findOne({ userId, itemId: '12345' })).toMatchObject({
			listing: { title: 'Listing', listedTime, pictureURL: 'https://example.test/image.jpg' }
		});
		expect(await client.db().collection('ebayactiveitems').countDocuments({ userId })).toBe(0);
	});

	it('waits for order details and finances to be embedded before returning', async () => {
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', ['12345'], {
					soldPrice: '20', shipping: '4', paidTime: '2026-02-02T00:00:00Z'
				})]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init, {
				title: 'Sold listing', picture: 'https://example.test/sold.jpg', startAt: '2026-01-02T00:00:00Z'
			});
			return Response.json({ transactions: [
				{ transactionType: 'SHIPPING_LABEL', amount: { value: '2' } },
				{ transactionType: 'SALE', totalFeeAmount: { value: '3' } }
			] });
		}));
		const locals = { ebayAccessToken: 'test-token', session: { userId } } as App.Locals;
		expect((await getMyEbayOrdersDates(locals, to, from)).status).toBe(200);
		expect(await client.db().collection('ebayitemmetadatas').findOne({ userId, itemId: '12345' })).toMatchObject({
			listing: { title: 'Sold listing', listedTime, pictureURL: 'https://example.test/sold.jpg' },
			sold: { soldTime, soldPrice: 20, feePrice: 3, shippingLabelCost: 2, finalShippingCost: 2 }
		});
	});

	it('paginates Fulfillment orders using the returned page length as the next offset', async () => {
		const orderRequests: URL[] = [];
		const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				const requestUrl = new URL(url);
				orderRequests.push(requestUrl);
				const order = requestUrl.searchParams.get('offset') === '0'
					? fulfillmentOrder('order-1', ['12345'])
					: fulfillmentOrder('order-2', ['67890']);
				return fulfillmentOrdersResponse([order], 2);
			}
			if (isListingLookup(init)) return listingLookupResponse(init, { title: 'Sold listing' });
			return Response.json({ transactions: [] });
		});
		vi.stubGlobal('fetch', fetchMock);
		const locals = { ebayAccessToken: 'test-token', session: { userId } } as App.Locals;

		expect((await getMyEbayOrdersDates(locals, to, from)).status).toBe(200);
		expect(orderRequests.map((requestUrl) => requestUrl.searchParams.get('offset'))).toEqual(['0', '1']);
		expect(orderRequests[0].searchParams.get('filter')).toContain(from.toISOString());
		expect(orderRequests[0].searchParams.get('filter')).toContain(to.toISOString());
		expect(await database.getEbayMetadata(userId, '12345')).toMatchObject({ ok: true });
		expect(await database.getEbayMetadata(userId, '67890')).toMatchObject({ ok: true });
	});

	it('keeps current-time requests within the Fulfillment date limits and accepts an empty result', async () => {
		const now = new Date();
		const fetchMock = vi.fn(async (_url: string) => Response.json({ total: 0 }));
		vi.stubGlobal('fetch', fetchMock);
		const locals = { ebayAccessToken: 'test-token', session: { userId } } as App.Locals;
		const olderThanTwoYears = new Date(now.getTime() - 800 * 24 * 60 * 60 * 1000);

		expect((await getMyEbayOrdersDates(locals, now, olderThanTwoYears)).status).toBe(200);
		const requestUrl = new URL(String(fetchMock.mock.calls[0][0]));
		const filter = requestUrl.searchParams.get('filter')!;
		expect(filter.endsWith('..]')).toBe(true);
		const start = new Date(filter.slice('creationdate:['.length).split('..')[0]);
		expect(now.getTime() - start.getTime()).toBeLessThan(730 * 24 * 60 * 60 * 1000);
	});

	it('logs an eBay HTTP error code without exposing its response body or token', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.stubGlobal('fetch', vi.fn(async () => Response.json({
			errors: [{ errorId: 12345, message: 'private details and test-token' }]
		}, { status: 400 })));
		const locals = { ebayAccessToken: 'test-token', session: { userId } } as App.Locals;

		expect(await getMyEbayOrdersDates(locals, to, from)).toMatchObject({ status: 400 });
		expect(error).toHaveBeenCalledWith('Fulfillment getOrders failed:', { status: 400, errorIds: [12345] });
		const output = JSON.stringify([...log.mock.calls, ...error.mock.calls]);
		expect(output).not.toContain('test-token');
		expect(output).not.toContain('private details');
	});

	it('stores listing and sale fields separately and reads them in reports and summaries', async () => {
		expect(await database.updateEbayMetadata(userId, 'item-1', {
			title: 'Listing', listedTime, soldTime, soldPrice: 0, feePrice: 2,
			shippingLabelCost: 5, finalShippingCost: -3, purchasePrice: 7
		}, true)).toBe(database.StatusCodes.OK);
		const item = await client.db().collection('ebayitemmetadatas').findOne({ userId, itemId: 'item-1' });
		expect(item).toMatchObject({
			listing: { title: 'Listing', listedTime },
			sold: { soldTime, soldPrice: 0, feePrice: 2, shippingLabelCost: 5, finalShippingCost: -3 },
			purchasePrice: 7
		});
		expect(item).not.toHaveProperty('soldTime');
		expect(item).not.toHaveProperty('title');
		expect(await database.getEbayMetadata(userId, 'item-1')).toMatchObject({ ok: true, data: { soldPrice: 0, feePrice: 2 } });
		expect(await database.getEbaySoldItemsForReport(userId, from, to)).toMatchObject({
			ok: true, data: [{ itemId: 'item-1', title: 'Listing', soldPrice: 0, purchasePrice: 7 }]
		});
		expect(await database.getEbayMetadataByDate(userId, from, to)).toMatchObject({
			ok: true, data: { itemCount: 1, grossSales: 0, totalFees: 2, totalPurchasePrice: 7, finalShippingCost: -3 }
		});
	});

	it('prefers updated embedded sale dates over stale legacy dates', async () => {
		await client.db().collection('ebayitemmetadatas').insertOne({ userId, itemId: 'item-1', soldTime, soldPrice: 12 });
		await database.updateEbayMetadata(userId, 'item-1', { soldTime: new Date('2026-03-01T00:00:00Z') });
		expect(await database.getEbaySoldItemsForReport(userId, from, to)).toEqual({ ok: true, data: [] });
	});

	it('returns no relist data for records without a relist sub-document', async () => {
		await client.db().collection('ebayitemmetadatas').insertOne({ userId, itemId: 'item-1' });
		expect(await database.getEbayMetadata(userId, 'item-1')).toMatchObject({
			ok: true,
			data: { relist: undefined }
		});
	});
});

describe('transaction ledger', () => {
	it('syncs seller sales from Fulfillment API orders', async () => {
		const financeTransactions = [{
			transactionType: 'SALE',
			transactionDate: soldTime.toISOString(),
			bookingEntry: 'CREDIT',
			amount: { value: '20.00', currency: 'USD' }
		}];
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', ['12345'])]);
			}
			return Response.json({ transactions: financeTransactions });
		}));
		const locals = { ebayAccessToken: 'test-token', session: { userId } } as App.Locals;

		expect(await syncEbayOrdersForRange(locals, from, to)).toEqual({ ok: true, synced: 1 });
		expect(await database.getEbayMetadata(userId, '12345')).toMatchObject({
			ok: true,
			data: { title: 'Sold listing', soldPrice: 20, soldTime, transactionLedger: { netAmount: 20 } }
		});
	});

	it('builds a ledger from a simple sale with fees', async () => {
		const transactions = [
			{
				transactionType: 'SALE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '50.00' },
				bookingEntry: 'CREDIT'
			},
			{
				transactionType: 'NON_SALE_CHARGE',
				feeType: 'FINAL_VALUE_FEE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '-5.00' },
				bookingEntry: 'DEBIT'
			}
		];
		const orderId = '12-34567-89101';
		const ledger = buildTransactionLedger(transactions, orderId);

		expect(ledger).toBeDefined();
		expect(ledger?.transactions).toHaveLength(2);
		expect(ledger?.totalSaleAmount).toBe(50.00);
		expect(ledger?.totalFees).toBe(-5.00);
		expect(ledger?.netAmount).toBe(45.00);
	});

	it('builds a ledger from a refunded order', async () => {
		const transactions = [
			{
				transactionType: 'SALE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '42.99' },
				bookingEntry: 'CREDIT'
			},
			{
				transactionType: 'NON_SALE_CHARGE',
				feeType: 'FINAL_VALUE_FEE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '-5.17' },
				bookingEntry: 'DEBIT'
			},
			{
				transactionType: 'SHIPPING_LABEL',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '-6.50' },
				bookingEntry: 'DEBIT'
			},
			{
				transactionType: 'REFUND',
				transactionDate: '2026-02-10T00:00:00Z',
				amount: { value: '-42.99' },
				bookingEntry: 'DEBIT'
			},
			{
				transactionType: 'NON_SALE_CHARGE',
				feeType: 'RETURN_LABEL_CHARGE',
				transactionDate: '2026-02-10T00:00:00Z',
				amount: { value: '-7.20' },
				bookingEntry: 'DEBIT'
			},
			{
				transactionType: 'CREDIT',
				transactionDate: '2026-02-10T00:00:00Z',
				amount: { value: '5.17' },
				bookingEntry: 'CREDIT'
			}
		];
		const orderId = '12-34567-89101';
		const ledger = buildTransactionLedger(transactions, orderId);

		expect(ledger).toBeDefined();
		expect(ledger?.transactions).toHaveLength(6);
		expect(ledger?.totalSaleAmount).toBe(42.99);
		expect(ledger?.totalRefunds).toBe(-42.99);
		expect(ledger?.totalFees).toBe(-5.17);
		expect(ledger?.totalOtherAmount).toBe(5.17);
		expect(ledger?.totalShippingLabels).toBe(-6.50 - 7.20); // Both label costs (shipping and return)
		expect(ledger?.netAmount).toBe(-13.70);
	});

	it('excludes refund funding transfers from newly built and previously saved ledgers', async () => {
		const amounts = [
			['SHIPPING_LABEL', 'label-1', -21.31],
			['TRANSFER', 'REFUND_CHARGE-6649398870', 160.47],
			['CREDIT', 'DISPUTE_HOLD_REVERSE-1', 213.12],
			['REFUND', 'refund-1', -182.55],
			['SHIPPING_LABEL', 'label-2', -3.21],
			['DISPUTE', 'DISPUTE_HOLD-1', -213.12],
			['SHIPPING_LABEL', 'label-3', -42.51],
			['SALE', 'sale-1', 182.15]
		] as const;
		const transactions = amounts.map(([transactionType, transactionId, amount]) => ({
			transactionType, transactionId, bookingEntry: amount < 0 ? 'DEBIT' : 'CREDIT',
			amount: { value: Math.abs(amount).toFixed(2), currency: 'USD' }
		}));
		const ledger = buildTransactionLedger(transactions, 'order-1');
		expect(ledger).toMatchObject({
			calculationVersion: 3, totalOtherAmount: 0, totalShippingLabels: -67.03,
			totalRefunds: -182.55, netAmount: -67.43
		});
		expect(ledger?.transactions).toHaveLength(8);
		expect(ledger?.transactions[1].description).toBe('Refund funding transfer (excluded from earnings)');

		await client.db().collection('ebayitemmetadatas').insertOne({
			userId, itemId: 'return', purchasePrice: 21, sold: {
				soldTime,
				transactionLedger: { ...ledger, calculationVersion: 2, totalOtherAmount: 160.47, netAmount: 93.04 }
			}
		});
		expect(await database.getEbayMetadata(userId, 'return')).toMatchObject({
			ok: true, data: { transactionLedger: { calculationVersion: 3, totalOtherAmount: 0, netAmount: -67.43 } }
		});
		const report = await database.getEbaySoldItemsForReport(userId, from, to);
		if (!report.ok) throw new Error('Expected report rows');
		expect(report.data).toHaveLength(1);
		expect(getEbayReportProfit(buildReportLines(report.data)[0])).toBe(-67.43);
	});

	it('handles a partial refund with selective fee credit', async () => {
		const transactions = [
			{
				transactionType: 'SALE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '100.00' },
				bookingEntry: 'CREDIT'
			},
			{
				transactionType: 'NON_SALE_CHARGE',
				feeType: 'FINAL_VALUE_FEE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '-10.00' },
				bookingEntry: 'DEBIT'
			},
			{
				transactionType: 'REFUND',
				transactionDate: '2026-02-10T00:00:00Z',
				amount: { value: '-50.00' },
				bookingEntry: 'DEBIT'
			},
			{
				transactionType: 'CREDIT',
				transactionDate: '2026-02-10T00:00:00Z',
				amount: { value: '5.00' },
				bookingEntry: 'CREDIT'
			}
		];
		const ledger = buildTransactionLedger(transactions);

		expect(ledger?.netAmount).toBe(45.00);
	});

	it('handles shipping labels correctly', async () => {
		const transactions = [
			{
				transactionType: 'SALE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '30.00' },
				bookingEntry: 'CREDIT'
			},
			{
				transactionType: 'SHIPPING_LABEL',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '-5.00' },
				bookingEntry: 'DEBIT'
			},
			{
				transactionType: 'NON_SALE_CHARGE',
				feeType: 'FINAL_VALUE_FEE',
				transactionDate: '2026-02-02T00:00:00Z',
				amount: { value: '-3.00' },
				bookingEntry: 'DEBIT'
			}
		];
		const ledger = buildTransactionLedger(transactions);

		expect(ledger?.totalSaleAmount).toBe(30.00);
		expect(ledger?.totalShippingLabels).toBe(-5.00);
		expect(ledger?.totalFees).toBe(-3.00);
		expect(ledger?.netAmount).toBe(22.00);
	});

	it('returns undefined for empty transactions', async () => {
		const ledger = buildTransactionLedger(null);
		expect(ledger).toBeUndefined();
	});

	it('returns undefined for empty transaction array', async () => {
		const ledger = buildTransactionLedger([]);
		expect(ledger).toBeUndefined();
	});

	it('persists and returns a refreshed ledger using signed Finance entries', async () => {
		const itemId = '147655690984';
		await client.db().collection('ebayitemmetadatas').insertOne({
			userId, itemId, purchasePrice: 40,
			sold: { transactionLedger: { netAmount: 999, totalRefunds: 0 } }
		});
		const transactions = [
			{ transactionType: 'CREDIT', bookingEntry: 'CREDIT', amount: { value: '237.95', currency: 'USD' } },
			{ transactionType: 'NON_SALE_CHARGE', bookingEntry: 'CREDIT', feeType: 'AD_FEE', amount: { value: '10.28', currency: 'USD' } },
			{ transactionType: 'REFUND', bookingEntry: 'DEBIT', amount: { value: '205.30', currency: 'USD' }, totalFeeAmount: { value: '32.65', currency: 'USD' } },
			{ transactionType: 'DISPUTE', bookingEntry: 'DEBIT', amount: { value: '237.95', currency: 'USD' } },
			{ transactionType: 'SHIPPING_LABEL', bookingEntry: 'DEBIT', amount: { value: '10.56', currency: 'USD' } },
			{ transactionType: 'NON_SALE_CHARGE', bookingEntry: 'DEBIT', feeType: 'AD_FEE', amount: { value: '10.28', currency: 'USD' } },
			{ transactionType: 'SALE', bookingEntry: 'CREDIT', amount: { value: '204.90', currency: 'USD' }, totalFeeAmount: { value: '33.05', currency: 'USD' } }
		];
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', [itemId], { soldPrice: '225' })]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init);
			return Response.json({ total: transactions.length, transactions });
		}));
		env.EBAY_ORDER_TRACE_ITEM_ID = '';
		const response = await getMyEbayOrders({ ebayAccessToken: 'test-token', session: { userId } } as App.Locals, 1);
		expect(response.status).toBe(200);
		if (!('data' in response)) throw new Error('Expected orders');
		const metadata = response.data.GetOrdersResponse.OrderArray.Order[0].Metadata;
		expect(response.data.GetOrdersResponse.OrderArray.Order[0].addFeeGeneral).toBe(0);
		expect(metadata).toMatchObject({
			purchasePrice: 40,
			transactionLedger: {
				calculationVersion: 3, totalRefunds: -205.3, totalShippingLabels: -10.56,
				totalFees: 0, totalOtherAmount: 0, netAmount: -10.96
			}
		});
		expect(metadata.transactionLedger.transactions).toHaveLength(7);
		expect(await database.getEbayMetadata(userId, itemId)).toMatchObject({
			ok: true, data: { transactionLedger: { netAmount: -10.96 } }
		});
		expect(await client.db().collection('ebayitemmetadatas').findOne({ userId, itemId })).toMatchObject({
			purchasePrice: 40, sold: { transactionLedger: { netAmount: -10.96, totalRefunds: -205.3 } }
		});
	});

	it('fetches all Finance pages before saving an order ledger', async () => {
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-2', ['12345'])]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init);
			if (new URL(url, 'https://example.test/').searchParams.get('offset') === '2') return Response.json({
				total: 3, transactions: [{ transactionType: 'REFUND', bookingEntry: 'DEBIT', amount: { value: '5.00' } }]
			});
			return Response.json({ total: 3, next: 'next-page', transactions: [
				{ transactionType: 'SALE', bookingEntry: 'CREDIT', amount: { value: '20.00' } },
				{ transactionType: 'SHIPPING_LABEL', bookingEntry: 'DEBIT', amount: { value: '2.00' } }
			] });
		}));
		env.EBAY_ORDER_TRACE_ITEM_ID = '';
		expect((await getMyEbayOrders({ ebayAccessToken: 'test-token', session: { userId } } as App.Locals, 1)).status).toBe(200);
		expect(await database.getEbayMetadata(userId, '12345')).toMatchObject({
			ok: true, data: { transactionLedger: { netAmount: 13, totalRefunds: -5 } }
		});
	});

	it('does not expose a legacy ledger with unverified calculations', async () => {
		await client.db().collection('ebayitemmetadatas').insertOne({
			userId, itemId: 'legacy', sold: { transactionLedger: { netAmount: 100 } }
		});
		const metadata = await database.getEbayMetadata(userId, 'legacy');
		expect(metadata.ok && metadata.data.transactionLedger).toBeUndefined();
	});

	it('does not overwrite or display a stale ledger if a Finance page fails', async () => {
		const ledger = { calculationVersion: 2, transactions: [], netAmount: 10 };
		await client.db().collection('ebayitemmetadatas').insertOne({
			userId, itemId: '12345', sold: { transactionLedger: ledger }
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', ['12345'])]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init);
			if (new URL(url, 'https://example.test/').searchParams.has('offset')) {
				return Response.json({ error: 'unavailable' }, { status: 503 });
			}
			return Response.json({
				total: 2, next: 'next-page',
				transactions: [{ transactionType: 'SALE', bookingEntry: 'CREDIT', amount: { value: '20' } }]
			});
		}));
		env.EBAY_ORDER_TRACE_ITEM_ID = '';
		const result = await getMyEbayOrders({ ebayAccessToken: 'test-token', session: { userId } } as App.Locals, 1);
		if (!('data' in result)) throw new Error('Expected orders');
		expect(result.data.GetOrdersResponse.OrderArray.Order[0].Metadata.transactionLedger).toBeUndefined();
		expect(await client.db().collection('ebayitemmetadatas').findOne({ userId, itemId: '12345' }))
			.toMatchObject({ sold: { transactionLedger: ledger } });
	});

	it('does not assign an order-level ledger to a multi-item order', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', ['12345', '67890'])]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init);
			return Response.json({ transactions: [{ transactionType: 'SALE', bookingEntry: 'CREDIT', amount: { value: '20' } }] });
		}));
		env.EBAY_ORDER_TRACE_ITEM_ID = '';
		const result = await getMyEbayOrders({ ebayAccessToken: 'test-token', session: { userId } } as App.Locals, 1);
		expect(result.status).toBe(200);
		expect(await client.db().collection('ebayitemmetadatas').countDocuments({ userId })).toBe(0);
	});

	it('rejects transactions without a valid booking entry or with non-USD currency', () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(buildTransactionLedger([{ transactionType: 'REFUND', amount: { value: '5' } }])).toBeUndefined();
		expect(buildTransactionLedger([{ transactionType: 'SALE', bookingEntry: 'CREDIT', amount: { value: '5', currency: 'EUR' } }])).toBeUndefined();
	});

	it('embeds transaction ledger in order metadata', async () => {
		vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes('/sell/fulfillment/v1/order')) {
				return fulfillmentOrdersResponse([fulfillmentOrder('order-1', ['12345'], {
					soldPrice: '50', shipping: '8', paidTime: '2026-02-02T00:00:00Z'
				})]);
			}
			if (isListingLookup(init)) return listingLookupResponse(init, {
				title: 'Test Item', picture: 'https://example.test/item.jpg', startAt: '2026-01-02T00:00:00Z'
			});
			return Response.json({ transactions: [
				{
					transactionType: 'SALE',
					transactionDate: '2026-02-02T00:00:00Z',
					amount: { value: '50.00' },
					bookingEntry: 'CREDIT'
				},
				{
					transactionType: 'NON_SALE_CHARGE',
					feeType: 'FINAL_VALUE_FEE',
					transactionDate: '2026-02-02T00:00:00Z',
					amount: { value: '-5.00' },
					bookingEntry: 'DEBIT'
				},
				{
					transactionType: 'SHIPPING_LABEL',
					transactionDate: '2026-02-02T00:00:00Z',
					amount: { value: '-8.00' },
					bookingEntry: 'DEBIT'
				}
			] });
		}));
		const locals = { ebayAccessToken: 'test-token', session: { userId } } as App.Locals;
		expect((await getMyEbayOrdersDates(locals, to, from)).status).toBe(200);
		const item = await client.db().collection('ebayitemmetadatas').findOne({ userId, itemId: '12345' });
		expect(item?.sold?.transactionLedger).toBeDefined();
		expect(item?.sold?.transactionLedger?.transactions).toHaveLength(3);
		expect(item?.sold?.transactionLedger?.netAmount).toBe(37.00);
	});
});
