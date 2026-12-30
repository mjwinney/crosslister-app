import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestMongo, startTestMongo, stopTestMongo } from '../../../test/mongo';
import { getRelistAt } from '$lib/relistSchedule';

const relistMock = vi.fn();

vi.mock('$lib/server/ebayUtils', () => ({
	refreshEbayToken: vi.fn(async () => true),
	relistEbayItemsWithPriceChange: (...args: unknown[]) => relistMock(...args)
}));

// Real database helpers, but no eBay token lookup.
vi.mock('$lib/server/DatabaseUtils', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/DatabaseUtils')>()),
	getEbayTokensFromDB: vi.fn(async () => ({
		status: 'success',
		data: { accessToken: 'test-access-secret', refreshToken: 'test-refresh-secret', refreshTokenStatus: 'valid', sellerUsername: 'seller' }
	}))
}));

await startTestMongo();
const db = await import('$lib/server/DatabaseUtils');
const { EbayItemMetadata } = await import('$lib/server/models/ebay-item-metadata');
const { GET } = await import('./+server');

const USER = 'user-1';
const DAY_MS = 24 * 60 * 60 * 1000;
const due = new Date('2026-01-01T00:00:00.000Z');

afterEach(clearTestMongo);
afterAll(stopTestMongo);

beforeEach(() => {
	relistMock.mockReset();
	// Mirrors the real helper, which moves the metadata row to the new item id.
	relistMock.mockImplementation(async (_locals, itemId: string) => {
		await db.replaceEbayItemId(USER, itemId, `${itemId}-relisted`);
		return {
			status: 200,
			data: { newItemId: `${itemId}-relisted`, oldListingEnded: true, idSwapped: true, newPrice: 95, basePrice: 100 }
		};
	});
});

function callCron(authorization?: string) {
	const request = new Request('http://localhost/api/relist-due', {
		headers: authorization ? { authorization } : {}
	});
	return (GET as any)({ request }) as Promise<Response>;
}

const authorized = 'Bearer test-cron-secret';

async function seed(itemId: string, discount: Record<string, unknown> = {}) {
	await db.updateEbayMetadata(USER, itemId, { relist: { enabled: true, at: due, ...(Object.keys(discount).length ? { discount } : {}) } }, true);
}

async function load(itemId: string) {
	return EbayItemMetadata.findOne({ itemId }).lean().exec();
}

describe('relist-due authorization', () => {
	it('returns 401 without an authorization header', async () => {
		expect((await callCron()).status).toBe(401);
		expect(relistMock).not.toHaveBeenCalled();
	});

	it('returns 401 with the wrong secret', async () => {
		expect((await callCron('Bearer wrong')).status).toBe(401);
		expect(relistMock).not.toHaveBeenCalled();
	});
});

describe('relist-due without a discount', () => {
	it('does not call eBay for items already recorded as sold', async () => {
		await seed('item-1');
		await db.updateEbayMetadata(USER, 'item-1', { soldTime: new Date('2026-01-02T00:00:00Z') });

		expect(await (await callCron(authorized)).json()).toEqual({ processed: 0, succeeded: 0, failed: 0 });
		expect(relistMock).not.toHaveBeenCalled();
		expect((await load('item-1'))?.relist?.enabled).toBe(true);
	});

	it('leaves relisting enabled when eBay reports that an item is not active', async () => {
		await seed('item-1');
		relistMock.mockResolvedValue({ status: 400, message: 'Listing item-1 was not relisted: its eBay status is Ended, not Active' });

		expect(await (await callCron(authorized)).json()).toEqual({ processed: 1, succeeded: 0, failed: 1 });
		expect(await load('item-1')).toMatchObject({
			relist: { enabled: true, at: due, lastResult: expect.stringContaining('not Active') }
		});
	});

	it('processes a due item without requiring a schedule marker', async () => {
		await db.updateEbayMetadata(USER, 'legacy', { relist: { enabled: true, at: due } }, true);

		expect(await (await callCron(authorized)).json()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
		expect(relistMock).toHaveBeenCalled();
	});

	it('relists at an unchanged price and leaves the discount fields alone', async () => {
		await seed('item-1', { enabled: false, percent: 12, maxPercent: 30 });

		const body = await (await callCron(authorized)).json();

		expect(body).toEqual({ processed: 1, succeeded: 1, failed: 0 });
		expect(relistMock).toHaveBeenCalledWith(expect.anything(), 'item-1', 0, undefined);
		expect(await load('item-1-relisted')).toMatchObject({
			relist: {
				discount: {
					enabled: false,
					percent: 12,
					maxPercent: 30,
					basePrice: null,
					lastPrice: null
				}
			}
		});
	});
});

describe('relist-due with a discount', () => {
	it('passes the discount settings and saves the base and last prices on success', async () => {
		await seed('item-1', { enabled: true, percent: 5, maxPercent: 20 });

		const body = await (await callCron(authorized)).json();

		expect(body).toEqual({ processed: 1, succeeded: 1, failed: 0 });
		expect(relistMock).toHaveBeenCalledWith(expect.anything(), 'item-1', 5, {
			maxPercent: 20,
			basePrice: null,
			lastPrice: null
		});

		const saved = await load('item-1-relisted');
		expect(saved).toMatchObject({
			relist: {
				lastResult: expect.stringMatching(/^success\nDiagnostics: /),
				lastAttemptAt: expect.any(Date),
				attemptCount: 0,
				discount: {
					basePrice: 100,
					lastPrice: 95
				}
			}
		});
		expect(saved!.relist!.at).toEqual(getRelistAt(saved!.currentListedAt!, saved!.relist!.lastAttemptAt!));
	});

	it('uses the replacement listing start time returned by eBay', async () => {
		const startTime = new Date(Date.now() - 10 * DAY_MS);
		relistMock.mockImplementation(async (_locals, itemId: string) => {
			await db.replaceEbayItemId(USER, itemId, `${itemId}-relisted`, startTime);
			return { status: 200, data: { newItemId: `${itemId}-relisted`, idSwapped: true, startTime } };
		});
		await seed('item-1');

		await callCron(authorized);

		expect(await load('item-1-relisted')).toMatchObject({
			currentListedAt: startTime,
			relist: {
				at: getRelistAt(startTime)
			}
		});
	});

	it('passes the stored base and last prices on later relists', async () => {
		await seed('item-1', {
			enabled: true,
			percent: 5,
			maxPercent: 20,
			basePrice: 100,
			lastPrice: 95
		});

		await callCron(authorized);

		expect(relistMock).toHaveBeenCalledWith(expect.anything(), 'item-1', 5, {
			maxPercent: 20,
			basePrice: 100,
			lastPrice: 95
		});
	});

	it('skips the relist when the stored discount settings are invalid', async () => {
		await seed('item-1', { enabled: true, percent: 30, maxPercent: 20 });

		const body = await (await callCron(authorized)).json();

		expect(body).toEqual({ processed: 1, succeeded: 0, failed: 1 });
		expect(relistMock).not.toHaveBeenCalled();
		const saved = await load('item-1');
		expect(saved).toMatchObject({
			relist: {
				lastResult: expect.stringMatching(/^invalid relist discount settings\nDiagnostics: /),
				attemptCount: 1,
				discount: {
					basePrice: null,
					lastPrice: null
				},
				at: due
			}
		});
	});

	it('keeps the price anchors and the due date when the relist fails', async () => {
		relistMock.mockResolvedValue({ status: 400, message: 'AddItem failed (HTTP 200): {"Errors":{"ErrorCode":123,"LongMessage":"Choose a valid category."}}' });
		await seed('item-1', {
			enabled: true,
			percent: 5,
			maxPercent: 20,
			basePrice: 100,
			lastPrice: 95
		});

		const body = await (await callCron(authorized)).json();

		expect(body).toEqual({ processed: 1, succeeded: 0, failed: 1 });
		const saved = await load('item-1');
		expect(saved).toMatchObject({
			relist: {
				lastResult: expect.stringContaining('failed: AddItem failed (HTTP 200): {"Errors":{"ErrorCode":123,"LongMessage":"Choose a valid category."}}'),
				attemptCount: 1,
				discount: {
					basePrice: 100,
					lastPrice: 95
				},
				at: due
			}
		});
	});

	it('records safe diagnostics for a failed attempt without storing credentials', async () => {
		relistMock.mockResolvedValue({
			status: 400,
			message: 'endListing rejected test-access-secret and test-refresh-secret'
		});
		await seed('item-1');

		await callCron(authorized);

		const saved = await load('item-1');
		const lastResult = saved!.relist!.lastResult!;
		const [message, diagnostics] = lastResult.split('\nDiagnostics: ');
		expect(message).toBe('failed: endListing rejected [REDACTED] and [REDACTED]');
		expect(JSON.parse(diagnostics)).toMatchObject({
			itemId: 'item-1',
			currentItemId: 'item-1',
			sellerUsername: 'seller',
			accessTokenPresent: true,
			accessTokenLast4: 'cret',
			tradingApiHost: expect.any(String),
			graphqlApiHost: expect.any(String),
			relistStatus: 400,
			requiresManualReview: false,
			attemptedAt: saved!.relist!.lastAttemptAt!.toISOString(),
			attemptNumber: 1
		});
		expect(lastResult).not.toContain('test-access-secret');
		expect(lastResult).not.toContain('test-refresh-secret');
	});

	it('does not expose a complete short access token', async () => {
		vi.mocked(db.getEbayTokensFromDB).mockResolvedValueOnce({
			status: 'success',
			data: {
				accessToken: 'abcd', refreshToken: 'test-refresh-secret', refreshTokenStatus: 'valid',
				sellerUsername: 'seller', reauthorizationRequired: false
			}
		});
		relistMock.mockResolvedValue({ status: 400, message: 'eBay rejected the request' });
		await seed('item-1');

		await callCron(authorized);

		const lastResult = (await load('item-1'))!.relist!.lastResult!;
		expect(JSON.parse(lastResult.split('\nDiagnostics: ')[1]).accessTokenLast4).toBeNull();
		expect(lastResult).not.toContain('abcd');
	});

	it('disables automatic relisting when a replacement is not confirmed after ending the original', async () => {
		relistMock.mockResolvedValue({
			status: 400,
			message: 'Original listing item-1 was ended; replacement was not confirmed. Check eBay before retrying.',
			requiresManualReview: true
		});
		await seed('item-1');

		expect(await (await callCron(authorized)).json()).toEqual({ processed: 1, succeeded: 0, failed: 1 });
		const saved = await load('item-1');
		expect(saved).toMatchObject({
			relist: {
				enabled: false,
				lastResult: expect.stringContaining('replacement was not confirmed'),
				attemptCount: 1
			}
		});
		expect(await (await callCron(authorized)).json()).toEqual({ processed: 0, succeeded: 0, failed: 0 });
	});

	it('records a thrown error as a failure without touching the price anchors', async () => {
		relistMock.mockRejectedValue(new Error('network down'));
		await seed('item-1', { enabled: true, percent: 5, maxPercent: 20 });

		const body = await (await callCron(authorized)).json();

		expect(body).toEqual({ processed: 1, succeeded: 0, failed: 1 });
		expect(await load('item-1')).toMatchObject({
			relist: {
				lastResult: expect.stringMatching(/^error: network down\nDiagnostics: /),
				discount: {
					basePrice: null,
					lastPrice: null
				}
			}
		});
	});

	it('ignores items that are not due', async () => {
		await db.updateEbayMetadata(
			USER,
			'item-1',
			{ relist: { enabled: true, at: new Date(Date.now() + DAY_MS), discount: { enabled: true } } },
			true
		);

		const body = await (await callCron(authorized)).json();

		expect(body).toEqual({ processed: 0, succeeded: 0, failed: 0 });
		expect(relistMock).not.toHaveBeenCalled();
	});
});
