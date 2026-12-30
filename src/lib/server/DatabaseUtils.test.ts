import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { clearTestMongo, startTestMongo, stopTestMongo } from '../../test/mongo';

// The in-memory server must be running before DatabaseUtils reads MONGODB_URI at import time.
await startTestMongo();
const db = await import('./DatabaseUtils');
const { EbayItemMetadata } = await import('./models/ebay-item-metadata');

const USER = 'user-1';

const discountFields = {
	relist: {
		enabled: true,
		discount: { enabled: true, percent: 10, maxPercent: 15, basePrice: 100, lastPrice: 90 }
	}
};

afterEach(clearTestMongo);
afterAll(stopTestMongo);

async function load(itemId: string, userId = USER) {
	return EbayItemMetadata.findOne({ itemId, userId }).lean().exec();
}

describe('updateEbayMetadata', () => {
	it('upserts a record and persists the discount fields in nested structure', async () => {
		const status = await db.updateEbayMetadata(USER, 'item-1', discountFields, true);
		expect(status).toBe(db.StatusCodes.OK);

		const saved = await load('item-1');
		// Verify data is written to new nested structure
		expect(saved?.relist?.enabled).toBe(true);
		expect(saved?.relist?.discount?.enabled).toBe(true);
		expect(saved?.relist?.discount?.percent).toBe(10);
		expect(saved?.relist?.discount?.maxPercent).toBe(15);
		expect(saved?.relist?.discount?.basePrice).toBe(100);
		expect(saved?.relist?.discount?.lastPrice).toBe(90);

		// Verify mapped result returns correct format
		const result = await db.getEbayMetadata(USER, 'item-1');
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toMatchObject(discountFields);
		}
	});

	it('applies the schema defaults for the discount fields', async () => {
		await db.updateEbayMetadata(USER, 'item-1', { purchasePrice: 5 }, true);

		const saved = await load('item-1');
		// Verify nested structure has defaults
		expect(saved?.relist?.discount?.enabled).toBe(false);
		expect(saved?.relist?.discount?.percent).toBe(5);
		expect(saved?.relist?.discount?.maxPercent).toBe(20);
		expect(saved?.relist?.discount?.basePrice).toBeNull();
		expect(saved?.relist?.discount?.lastPrice).toBeNull();
	});

	it('does not create a record when upsert is false', async () => {
		const status = await db.updateEbayMetadata(USER, 'missing', { purchasePrice: 5 });
		expect(status).toBe(db.StatusCodes.BadRequest);
		expect(await load('missing')).toBeNull();
	});

	it('clears the base and last prices when null is saved', async () => {
		await db.updateEbayMetadata(USER, 'item-1', discountFields, true);
		await db.updateEbayMetadata(USER, 'item-1', { relist: { discount: { basePrice: null, lastPrice: null } } });

		const saved = await load('item-1');
		expect(saved?.relist?.discount?.basePrice).toBeNull();
		expect(saved?.relist?.discount?.lastPrice).toBeNull();
		expect(saved?.relist?.discount?.percent).toBe(10);
	});

	it('leaves other users records alone', async () => {
		await db.updateEbayMetadata('user-2', 'item-1', { purchasePrice: 1 }, true);
		await db.updateEbayMetadata(USER, 'item-1', { purchasePrice: 2 }, true);

		expect((await load('item-1', 'user-2'))?.purchasePrice).toBe(1);
		expect((await load('item-1', USER))?.purchasePrice).toBe(2);
	});

	describe('originalListedAt', () => {
		const first = new Date('2026-01-01T00:00:00.000Z');
		const second = new Date('2026-02-01T00:00:00.000Z');

		it('is set from currentListedAt on first insert', async () => {
			await db.updateEbayMetadata(USER, 'item-1', { currentListedAt: first }, true);

			const saved = await load('item-1');
			expect(saved?.originalListedAt).toEqual(first);
			expect(saved?.currentListedAt).toEqual(first);
		});

		it('is never overwritten by later updates', async () => {
			await db.updateEbayMetadata(USER, 'item-1', { currentListedAt: first }, true);
			await db.updateEbayMetadata(USER, 'item-1', { currentListedAt: second, originalListedAt: second });

			const saved = await load('item-1');
			expect(saved?.originalListedAt).toEqual(first);
			expect(saved?.currentListedAt).toEqual(second);
		});

		it('is backfilled when an existing record has none', async () => {
			await EbayItemMetadata.create({ itemId: 'item-1', userId: USER });
			await db.updateEbayMetadata(USER, 'item-1', { currentListedAt: second });

			expect((await load('item-1'))?.originalListedAt).toEqual(second);
		});
	});
});

describe('relist reads', () => {
	const due = new Date('2026-01-01T00:00:00.000Z');
	const now = new Date('2026-06-01T00:00:00.000Z');

	async function seedDue() {
		await db.updateEbayMetadata(USER, 'item-1', { relist: { ...discountFields.relist, at: due } }, true);
	}

	it('getDueRelistGroupsByUser returns the discount fields', async () => {
		await seedDue();

		const result = await db.getDueRelistGroupsByUser(now, 10, 10);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.data).toHaveLength(1);
		expect(result.data[0].userId).toBe(USER);
		expect(result.data[0].items[0]).toMatchObject({ itemId: 'item-1', metadata: discountFields });
	});

	it('getDueRelistGroupsByUser skips items that are not due or not enabled', async () => {
		await db.updateEbayMetadata(USER, 'future', { relist: { enabled: true, at: new Date('2027-01-01T00:00:00.000Z') } }, true);
		await db.updateEbayMetadata(USER, 'off', { relist: { enabled: false, at: due } }, true);

		const result = await db.getDueRelistGroupsByUser(now, 10, 10);
		expect(result.ok && result.data).toEqual([]);
	});

	it('excludes sold records in both current and legacy layouts from due reads', async () => {
		await seedDue();
		await db.updateEbayMetadata(USER, 'sold', { soldTime: due, relist: { enabled: true, at: due } }, true);
		await EbayItemMetadata.create({ userId: USER, itemId: 'legacy-sold', soldTime: due, relist: { enabled: true, at: due } });
		await db.updateEbayMetadata('user-2', 'sold', { relist: { enabled: true, at: due } }, true);

		const grouped = await db.getDueRelistGroupsByUser(now, 10, 10);
		expect(grouped.ok && grouped.data.map((group) => [group.userId, group.items.map((item) => item.itemId)]).sort())
			.toEqual([[USER, ['item-1']], ['user-2', ['sold']]]);
		const flat = await db.getItemsDueForRelist(now);
		expect(flat.ok && flat.data.map(({ userId, itemId }) => `${userId}:${itemId}`).sort())
			.toEqual(['user-1:item-1', 'user-2:sold']);
	});

	it('getItemsDueForRelist returns the discount fields', async () => {
		await seedDue();

		const result = await db.getItemsDueForRelist(now);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.data[0]).toMatchObject({ itemId: 'item-1', userId: USER, metadata: discountFields });
	});

	it('getEbayMetadata returns the discount fields', async () => {
		await seedDue();

		const result = await db.getEbayMetadata(USER, 'item-1');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.data).toMatchObject(discountFields);
	});

	it('getEbayMetadata returns the latest relist failure for the owning user', async () => {
		await db.updateEbayMetadata(USER, 'item-1', { relist: { enabled: true, lastResult: 'failed: eBay rejected listing' } }, true);
		await db.updateEbayMetadata('user-2', 'item-1', { relist: { lastResult: 'success' } }, true);

		const result = await db.getEbayMetadata(USER, 'item-1');
		expect(result).toMatchObject({ ok: true, data: { relist: { lastResult: 'failed: eBay rejected listing' } } });
	});
});

describe('replaceEbayItemId', () => {
	it('moves the record to the new id and keeps the discount fields', async () => {
		const listedAt = new Date('2026-03-01T00:00:00.000Z');
		await db.updateEbayMetadata(USER, 'old-id', { ...discountFields, purchasePrice: 12 }, true);

		const status = await db.replaceEbayItemId(USER, 'old-id', 'new-id', listedAt);
		expect(status).toBe(db.StatusCodes.OK);

		expect(await load('old-id')).toBeNull();
		const moved = await load('new-id');
		// Verify nested structure
		expect(moved?.relist?.enabled).toBe(true);
		expect(moved?.relist?.discount?.enabled).toBe(true);
		expect(moved?.purchasePrice).toBe(12);
		expect(moved?.currentListedAt).toEqual(listedAt);
		expect(moved?.relist).toMatchObject({ lastAttemptAt: listedAt, lastResult: 'success', attemptCount: 0 });

		// Verify mapped result includes all fields
		const result = await db.getEbayMetadata(USER, 'new-id');
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toMatchObject({
				...discountFields,
				purchasePrice: 12,
				relist: { ...discountFields.relist, lastAttemptAt: listedAt, lastResult: 'success' }
			});
		}
	});

	it('records a later failure instead of reporting the previous success', async () => {
		const first = new Date('2026-03-01T00:00:00.000Z');
		const second = new Date('2026-04-01T00:00:00.000Z');
		await db.updateEbayMetadata(USER, 'old-id', { purchasePrice: 12 }, true);
		await db.replaceEbayItemId(USER, 'old-id', 'middle-id', first);
		await db.replaceEbayItemId(USER, 'middle-id', 'new-id', second);
		await db.markRelistFailure(USER, 'new-id', 'failed');
		await db.updateEbayMetadata(USER, 'new-id', { relist: { enabled: false } });

		expect((await load('new-id'))?.relist).toMatchObject({ lastResult: 'failed', lastAttemptAt: expect.any(Date) });
	});

	it('records a relist date when no start time is supplied', async () => {
		await db.updateEbayMetadata(USER, 'old-id', { purchasePrice: 12 }, true);
		const before = Date.now();
		await db.replaceEbayItemId(USER, 'old-id', 'new-id');
		const after = Date.now();

		const date = (await load('new-id'))?.relist?.lastAttemptAt;
		expect(date).toBeInstanceOf(Date);
		expect(date!.getTime()).toBeGreaterThanOrEqual(before);
		expect(date!.getTime()).toBeLessThanOrEqual(after);
	});
});

describe('markRelistSuccess / markRelistFailure', () => {
	it('markRelistSuccess schedules the next relist and resets the attempt count', async () => {
		await db.updateEbayMetadata(USER, 'item-1', { relist: { enabled: true, attemptCount: 3 } }, true);
		const listedAt = new Date('2026-04-01T00:00:00.000Z');

		const status = await db.markRelistSuccess(USER, 'item-1', { listedAt });
		expect(status).toBe(db.StatusCodes.OK);

		const saved = await load('item-1');
		expect(saved?.relist?.attemptCount).toBe(0);
		expect(saved?.relist?.lastResult).toBe('success');
		expect(saved?.relist?.lastAttemptAt).toEqual(listedAt);
		expect(saved?.relist?.at).toEqual(new Date('2026-04-29T00:00:00.000Z'));
	});

	it('markRelistFailure increments the attempt count and records the reason', async () => {
		await db.updateEbayMetadata(USER, 'item-1', { relist: { enabled: true } }, true);

		await db.markRelistFailure(USER, 'item-1', 'boom');
		await db.markRelistFailure(USER, 'item-1', 'boom again');

		const saved = await load('item-1');
		expect(saved?.relist?.attemptCount).toBe(2);
		expect(saved?.relist?.lastResult).toBe('boom again');
	});

	it('markRelistFailure reports a missing record', async () => {
		expect(await db.markRelistFailure(USER, 'missing', 'boom')).toBe(db.StatusCodes.NotFound);
	});
});

describe('relist storage', () => {
	it('writes relist fields to nested structure', async () => {
		const status = await db.updateEbayMetadata(USER, 'item-new', discountFields, true);
		expect(status).toBe(db.StatusCodes.OK);

		const saved = await load('item-new');
		expect(saved?.relist?.enabled).toBe(true);
		expect(saved?.relist?.discount?.enabled).toBe(true);
		expect(saved?.relist?.discount?.percent).toBe(10);
	});
});
