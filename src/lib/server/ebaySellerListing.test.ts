import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMyEbayItem, listingPrice } from './ebaySellerListing';
import { sellerListing, sellerListingsResponse } from '../../test/sellerListing';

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

	it('is fetched separately for an auction and supplies the current price', async () => {
		const listing = sellerListing();
		listing.listingTerms.listingFormat = 'AUCTION';
		const leadingBid = { bidAmount: { original: { value: '42' } } };
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json(sellerListingsResponse(listing)))
			.mockResolvedValueOnce(Response.json(sellerListingsResponse({
				listingId: 'item-1', items: [{ auctionDataSummary: { leadingBid } }]
			})));
		vi.stubGlobal('fetch', fetchMock);

		const result = await getMyEbayItem(locals, 'item-1');

		expect(result.ok && listingPrice(result.listing)).toBe(42);
		expect(queries(fetchMock)[1]).toContain('auctionDataSummary');
	});
});
