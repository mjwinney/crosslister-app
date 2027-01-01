import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMyEbayItem, listingPrice } from './ebaySellerListing';
import { sellerListing, sellerListingsResponse } from '../../test/sellerListing';
import { POST as activeItemsPost } from '../../routes/auth/active-items/get-ebay-item-details/+server';
import { POST as poshmarkItemsPost } from '../../routes/auth/poshmark-active-items/get-ebay-item-details/+server';

const locals = { ebayAccessToken: 'test-token' } as App.Locals;
afterEach(() => vi.unstubAllGlobals());

const queries = (fetchMock: ReturnType<typeof vi.fn>) =>
	fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).query as string);

describe('getMyEbayItem auction data', () => {
	it('is not requested for a fixed price listing, which eBay would answer with an error', async () => {
		const fetchMock = vi.fn(async () => Response.json(sellerListingsResponse(sellerListing())));
		vi.stubGlobal('fetch', fetchMock);

		expect((await getMyEbayItem(locals, 'item-1', 'full')).ok).toBe(true);
		expect(queries(fetchMock)).toHaveLength(1);
		expect(queries(fetchMock)[0]).not.toContain('auctionDataSummary');
	});

	it.each(['summary', 'prelisting'] as const)('is fetched separately for a %s auction and supplies the current price', async (detail) => {
		const listing = sellerListing();
		listing.listingTerms.listingFormat = 'AUCTION';
		const leadingBid = { bidAmount: { original: { value: '42' } } };
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json(sellerListingsResponse(listing)))
			.mockResolvedValueOnce(Response.json(sellerListingsResponse({
				listingId: 'item-1', items: [{ auctionDataSummary: { leadingBid } }]
			})));
		vi.stubGlobal('fetch', fetchMock);

		const result = await getMyEbayItem(locals, 'item-1', detail);

		expect(result.ok && listingPrice(result.listing)).toBe(42);
		expect(queries(fetchMock)[1]).toContain('auctionDataSummary');
	});
});

describe('Poshmark prelisting', () => {
	it.each([
		['active items', activeItemsPost],
		['Poshmark active items', poshmarkItemsPost]
	])('fetches the fields needed by %s without requesting unsupported tracking data', async (_label, post) => {
		const listing = sellerListing();
		const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
			const query = JSON.parse(String(init.body)).query as string;
			if (query.includes('inventoryTrackingBySku')) {
				return Response.json({ errors: [{ message: 'Cannot query field "inventoryTrackingBySku".' }] }, { status: 400 });
			}
			return Response.json(sellerListingsResponse(listing));
		});
		vi.stubGlobal('fetch', fetchMock);
		const form = new FormData();
		form.set('itemId', JSON.stringify('item-1'));

		const event = { request: new Request('http://localhost', { method: 'POST', body: form }), locals };
		const response = await post(event as Parameters<typeof activeItemsPost>[0] & Parameters<typeof poshmarkItemsPost>[0]);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			itemDetails: {
				title: 'Test item',
				description: 'Nice',
				pictureURL: ['https://i.ebayimg.com/a.jpg', 'http://i.ebayimg.com/b.jpg'],
				condition: 'Good',
				category: expect.any(Object),
				price: 100
			}
		});
		const query = queries(fetchMock)[0];
		for (const field of ['title', 'description', 'images', 'itemConditionId', 'categoryId', 'ancestors', 'fixedPrice']) {
			expect(query).toContain(field);
		}
		expect(query).not.toContain('inventoryTrackingBySku');
	});
});
