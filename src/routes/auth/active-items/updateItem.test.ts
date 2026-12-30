import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestMongo, startTestMongo, stopTestMongo } from '../../../test/mongo';
import { getRelistAt } from '$lib/relistSchedule';

// The page server module pulls in the eBay client, which is irrelevant to updateItem.
vi.mock('$lib/server/ebayUtils', () => ({
	getMyEbaySellingActive: vi.fn(),
	findItemsByKeywords: vi.fn(),
	relistEbayItemsWithPriceChange: vi.fn()
}));

await startTestMongo();
const db = await import('$lib/server/DatabaseUtils');
const { EbayItemMetadata } = await import('$lib/server/models/ebay-item-metadata');
const { EbayActiveItems } = await import('$lib/server/models/ebay-active-items');
const { actions } = await import('./+page.server');
const { relistEbayItemsWithPriceChange } = await import('$lib/server/ebayUtils');

const USER = 'user-1';

// The action queries the model directly and relies on the app's request hooks having opened the connection.
beforeAll(() => db.connectToDatabase());
beforeEach(async () => {
	await EbayActiveItems.create({ userId: USER, itemId: 'item-1', StartTime: new Date(Date.now() - 10 * 86400000) });
});
afterEach(clearTestMongo);
afterAll(stopTestMongo);

const signedIn = { session: { userId: USER } };

// `userId` is the signed-in user; `formUserId` is what the (untrusted) client claims in the form.
async function callUpdateItem(
	metaData: unknown,
	{ itemId = 'item-1', userId = USER, formUserId }: { itemId?: string; userId?: string | null; formUserId?: string } = {}
) {
	const formData = new FormData();
	formData.set('itemId', itemId);
	if (formUserId !== undefined) formData.set('userId', formUserId);
	formData.set('metaData', JSON.stringify(metaData));
	const request = new Request('http://localhost/auth/active-items?/updateItem', { method: 'POST', body: formData });
	return (actions.updateItem as any)({ request, locals: { session: userId ? { userId } : null } });
}

async function load(itemId = 'item-1') {
	return EbayItemMetadata.findOne({ itemId }).lean().exec();
}

const enabledDiscount = {
	relist: { enabled: true, discount: { enabled: true, percent: 5, maxPercent: 20 } }
};

const withDiscount = (discount: Record<string, unknown>, relist: Record<string, unknown> = {}) => ({
	relist: { ...enabledDiscount.relist, ...relist, discount: { ...enabledDiscount.relist.discount, ...discount } }
});

describe('updateItem', () => {
	it('schedules from the stored listing start and preserves the schedule on later edits', async () => {
		const active = await EbayActiveItems.findOne({ userId: USER, itemId: 'item-1' }).lean().exec();
		const expected = getRelistAt(active!.StartTime);

		const result = await callUpdateItem({ relist: { enabled: true, at: '2027-01-01T00:00:00.000Z' } });
		expect(result).toMatchObject({ success: true });
		expect((await load())?.relist?.at).toEqual(expected);

		await callUpdateItem({ relist: { enabled: true, at: '2028-01-01T00:00:00.000Z' }, purchasePrice: 12 });
		expect(await load()).toMatchObject({ relist: { at: expected }, purchasePrice: 12 });
	});

	describe('manual relist attempts', () => {
		async function relist() {
			const formData = new FormData();
			formData.set('itemId', 'item-1');
			const request = new Request('http://localhost/auth/active-items?/relistEbayItemsWithPriceChange', {
				method: 'POST',
				body: formData
			});
			return (actions.relistEbayItemsWithPriceChange as any)({ request, locals: signedIn });
		}

		it('records a failed manual attempt after an earlier success', async () => {
			await db.updateEbayMetadata(USER, 'item-1', {
				relist: { lastResult: 'success', lastAttemptAt: new Date('2026-01-01T00:00:00Z') }
			}, true);
			vi.mocked(relistEbayItemsWithPriceChange).mockResolvedValueOnce({ status: 400, message: 'failed' });

			expect((await relist()).status).toBe(500);
			expect((await load())?.relist).toMatchObject({
				lastResult: 'failed: manual relist',
				lastAttemptAt: expect.any(Date)
			});
		});

		it('records unexpected manual errors before propagating them', async () => {
			await db.updateEbayMetadata(USER, 'item-1', { relist: { lastResult: 'success' } }, true);
			vi.mocked(relistEbayItemsWithPriceChange).mockRejectedValueOnce(new Error('network error'));

			await expect(relist()).rejects.toThrow('network error');
			expect((await load())?.relist?.lastResult).toBe('failed: manual relist');
		});

		it('records an unsuccessful metadata move instead of reporting success', async () => {
			await db.updateEbayMetadata(USER, 'item-1', { relist: { lastResult: 'success' } }, true);
			vi.mocked(relistEbayItemsWithPriceChange).mockResolvedValueOnce({
				status: 200,
				data: { newItemId: 'new-id', idSwapped: false }
			});

			expect((await relist()).status).toBe(500);
			expect((await load())?.relist?.lastResult).toBe('failed: manual relist');
		});
	});

	it('rejects enabling without an active listing start time', async () => {
		const result = await callUpdateItem({ relist: { enabled: true } }, { itemId: 'missing' });
		expect(result.status).toBe(400);
		expect(await load('missing')).toBeNull();
	});

	it('returns 400 when required form fields are missing', async () => {
		const request = new Request('http://localhost', { method: 'POST', body: new FormData() });
		const result = await (actions.updateItem as any)({ request, locals: signedIn });
		expect(result.status).toBe(400);
	});

	it('returns 400 for invalid JSON metadata', async () => {
		const formData = new FormData();
		formData.set('itemId', 'item-1');
		formData.set('metaData', '{not json');
		const result = await (actions.updateItem as any)({
			request: new Request('http://localhost', { method: 'POST', body: formData }),
			locals: signedIn
		});
		expect(result.status).toBe(400);
	});

	it.each([['null'], ['[]'], ['5']])('returns 400 when metadata is %s rather than an object', async (json) => {
		const formData = new FormData();
		formData.set('itemId', 'item-1');
		formData.set('metaData', json);
		const result = await (actions.updateItem as any)({
			request: new Request('http://localhost', { method: 'POST', body: formData }),
			locals: signedIn
		});
		expect(result.status).toBe(400);
	});

	describe('identity', () => {
		it('returns 401 and writes nothing when nobody is signed in', async () => {
			const result = await callUpdateItem({ purchasePrice: 1 }, { userId: null, formUserId: USER });

			expect(result.status).toBe(401);
			expect(await load()).toBeNull();
		});

		it('saves under the signed-in user even when the form claims another user', async () => {
			const result = await callUpdateItem({ purchasePrice: 1 }, { userId: USER, formUserId: 'someone-else' });

			expect(result).toMatchObject({ success: true });
			expect(await load()).toMatchObject({ userId: USER, purchasePrice: 1 });
		});

		it('does not let a form userId impersonate the owner of an existing item', async () => {
			await db.updateEbayMetadata('owner', 'item-1', { purchasePrice: 1 }, true);

			const result = await callUpdateItem({ purchasePrice: 999 }, { userId: 'intruder', formUserId: 'owner' });

			expect(result.status).toBe(403);
			expect(await load()).toMatchObject({ userId: 'owner', purchasePrice: 1 });
		});

		it('does not let metadata reassign the record to another user or item id', async () => {
			await callUpdateItem({ purchasePrice: 1 });

			const result = await callUpdateItem({ purchasePrice: 2, userId: 'someone-else', itemId: 'other-item', _id: 'x' });

			expect(result).toMatchObject({ success: true });
			expect(await load()).toMatchObject({ userId: USER, itemId: 'item-1', purchasePrice: 2 });
			expect(await load('other-item')).toBeNull();
		});
	});

	it.each([
		['discount equal to max', { percent: 20, maxPercent: 20 }],
		['discount above max', { percent: 20, maxPercent: 10 }],
		['decimal discount', { percent: 2.5, maxPercent: 20 }],
		['max over 50', { percent: 5, maxPercent: 51 }],
		['zero discount', { percent: 0, maxPercent: 20 }],
		['missing values', {}]
	])('rejects enabling the discount with %s', async (_name, values) => {
		const result = await callUpdateItem({ relist: { enabled: true, discount: { enabled: true, ...values } } });

		expect(result.status).toBe(400);
		expect(await load()).toBeNull();
	});

	it('saves a valid discount and clears the price anchors when it is newly enabled', async () => {
		await db.updateEbayMetadata(USER, 'item-1', { relist: { discount: { basePrice: 99, lastPrice: 88 } } }, true);

		const result = await callUpdateItem(withDiscount({ basePrice: 77, lastPrice: 66 }));

		expect(result).toMatchObject({ success: true });
		expect(await load()).toMatchObject({
			relist: {
				discount: {
					enabled: true,
					percent: 5,
					maxPercent: 20,
					basePrice: null,
					lastPrice: null
				}
			}
		});
	});

	it('rejects changing the percentages while the discount is enabled', async () => {
		await callUpdateItem(enabledDiscount);

		const result = await callUpdateItem(withDiscount({ percent: 8 }));

		expect(result.status).toBe(400);
		expect(await load()).toMatchObject({ relist: { discount: { percent: 5, maxPercent: 20 } } });
	});

	it('does not let a stale client overwrite the price anchors set by the relist job', async () => {
		await callUpdateItem(enabledDiscount);
		await db.updateEbayMetadata(USER, 'item-1', { relist: { discount: { basePrice: 100, lastPrice: 95 } } });

		// An unrelated edit (e.g. purchase price) sent with stale anchors from the page.
		const result = await callUpdateItem({
			...withDiscount({ basePrice: null, lastPrice: 1 }),
			purchasePrice: 12
		});

		expect(result).toMatchObject({ success: true });
		const doc = await load();
		expect(doc?.purchasePrice).toBe(12);
		expect(doc?.relist?.discount?.basePrice).toBe(100);
		expect(doc?.relist?.discount?.lastPrice).toBe(95);
	});

	it('clears the price anchors when the discount is switched off and keeps the percentages', async () => {
		await callUpdateItem(enabledDiscount);
		await db.updateEbayMetadata(USER, 'item-1', { relist: { discount: { basePrice: 100, lastPrice: 95 } } });

		const result = await callUpdateItem(withDiscount({ enabled: false }));

		expect(result).toMatchObject({ success: true });
		const doc = await load();
		expect(doc?.relist?.discount?.enabled).toBe(false);
		expect(doc?.relist?.discount?.percent).toBe(5);
		expect(doc?.relist?.discount?.maxPercent).toBe(20);
		expect(doc?.relist?.discount?.basePrice).toBeNull();
		expect(doc?.relist?.discount?.lastPrice).toBeNull();
	});

	it('allows changing the percentages while the discount is disabled', async () => {
		await callUpdateItem(withDiscount({ enabled: false, percent: 12, maxPercent: 30 }));

		const doc = await load();
		expect(doc?.relist?.discount?.percent).toBe(12);
		expect(doc?.relist?.discount?.maxPercent).toBe(30);
	});

	it('returns 403 and changes nothing when the item belongs to another user', async () => {
		await db.updateEbayMetadata('owner', 'item-1', { purchasePrice: 1 }, true);

		const result = await callUpdateItem({ ...enabledDiscount }, { userId: 'intruder' });

		expect(result.status).toBe(403);
		const doc = await load();
		expect(doc?.userId).toBe('owner');
		expect(doc?.purchasePrice).toBe(1);
		expect(doc?.relist?.discount?.enabled).toBe(false);
	});

	it('clears relistAt when relisting is disabled', async () => {
		await callUpdateItem({ relist: { enabled: true, at: '2026-12-01T00:00:00.000Z' } });
		await callUpdateItem({ relist: { enabled: false, at: '2026-12-01T00:00:00.000Z' } });

		const doc = await load();
		expect(doc?.relist?.at).toBeNull();
	});
});
