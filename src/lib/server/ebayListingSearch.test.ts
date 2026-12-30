import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchListingSearchPage } from './ebayListingSearch';
import { getMyEbaySellingActive, getMyEbaySellingScheduled, getMyEbaySellingUnsold } from './ebayUtils';

const locals = { ebayAccessToken: 'test-token', session: { userId: 'user-1' } } as App.Locals;

function listing(id: string, sold: number | null) {
	return { listingId: id, listing: {
		listingId: id,
		sellerProduct: { title: `Listing ${id}`, images: [{ ebayImageUrl: 'https://example.test/image.jpg' }] },
		listingTerms: { listingFormat: 'FIXED_PRICE' },
		items: [{ itemTerms: { availability: { quantitySold: sold }, pricingTerms: { fixedPrice: { original: { value: '12.50' } } } } }]
	} };
}

function searchPage(bucket: string, listings: ReturnType<typeof listing>[] | null, total: number, pages: number, next: string | null) {
	return Response.json({ data: { sellerListingSearch: { [bucket]: {
		__typename: 'SellerListings', listings,
		pagination: total ? { totalElements: total, totalPages: pages, nextCursor: next } : null
	} } } });
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('eBay listing search', () => {
	it.each([
		['a single available fixed price US listing', {}, null],
		['an auction', { listingTerms: { listingFormat: 'AUCTION' } }, 'Only fixed price listings can be relisted.'],
		['a non-US listing', { marketplace: 'EBAY_GB' }, 'Only eBay US listings can be relisted.'],
		['a variation listing', { __typename: 'VariationListing' }, 'Listings with variations cannot be relisted.'],
		['a listing with a previous sale', { items: [{ itemTerms: { availability: { quantityAvailable: 1, quantitySold: 1 } } }] },
			'Listings that have already sold cannot be relisted.'],
		['more than one available item', { items: [{ itemTerms: { availability: { quantityAvailable: 3 } } }] },
			'Only listings with 1 available item can be relisted (this one has 3).']
	])('determines relist eligibility for %s', async (_name, overrides, reason) => {
		const entry = listing('1', 0);
		Object.assign(entry.listing, {
			__typename: 'SingleSkuListing', marketplace: 'EBAY_US',
			items: [{ itemTerms: { availability: { quantityAvailable: 1 } } }]
		}, overrides);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(searchPage('activeListings', [entry], 1, 1, null)));

		const result = await fetchListingSearchPage(locals, 'activeListings', 20);

		expect(result).toMatchObject({ ok: true, page: { items: [{ relistBlockedReason: reason }] } });
	});

	it('does not emit listing search traces', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.stubGlobal('fetch', vi.fn()
			.mockResolvedValueOnce(searchPage('activeListings', null, 0, 0, null))
			.mockResolvedValueOnce(searchPage('scheduledListings', [listing('private-id', 0)], 1, 1, null))
			.mockResolvedValueOnce(searchPage('endedListings', null, 0, 0, null)));

		expect((await getMyEbaySellingActive(locals)).status).toBe(200);
		expect((await getMyEbaySellingScheduled(locals)).status).toBe(200);
		expect((await getMyEbaySellingUnsold(locals)).status).toBe(200);

		expect(log).not.toHaveBeenCalled();
	});

	it('selects sellerListingSearch and maps the listing into the existing page shape', async () => {
		const fetchMock = vi.fn().mockResolvedValue(searchPage('scheduledListings', [listing('1', 0)], 1, 1, null));
		vi.stubGlobal('fetch', fetchMock);
		const result = await getMyEbaySellingScheduled(locals);
		expect(result.status).toBe(200);
		if (!('data' in result)) throw new Error(result.message);
		expect(result.data.GetMyeBaySellingResponse.ScheduledList).toMatchObject({
			ItemArray: { Item: [{ ItemID: '1', PictureDetails: { GalleryURL: 'https://example.test/image.jpg' }, SellingStatus: { CurrentPrice: 12.5 } }] },
			PaginationResult: { TotalNumberOfEntries: 1, TotalNumberOfPages: 1 }
		});
		const body = JSON.parse(fetchMock.mock.calls[0][1].body);
		expect(body.query).toMatch(/sellerListingSearch\s*{\s*scheduledListings/);
		expect(body.variables.input.pagination).toEqual({ maxPageSize: 20 });
	});

	it('accepts an empty search with null pagination and listings', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(searchPage('activeListings', null, 0, 0, null)));
		const result = await fetchListingSearchPage(locals, 'activeListings', 200);
		expect(result).toEqual({ ok: true, page: { items: [], total: 0, totalPages: 0, nextCursor: null } });
	});

	it('follows search cursors when requesting a later scheduled page', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(searchPage('scheduledListings', [listing('1', 0)], 2, 2, 'opaque-cursor'))
			.mockResolvedValueOnce(searchPage('scheduledListings', [listing('2', 0)], 2, 2, null));
		vi.stubGlobal('fetch', fetchMock);
		const result = await getMyEbaySellingScheduled(locals, 2);
		if (!('data' in result)) throw new Error(result.message);
		expect(result.data.GetMyeBaySellingResponse.ScheduledList.ItemArray.Item[0].ItemID).toBe('2');
		expect(JSON.parse(fetchMock.mock.calls[1][1].body).variables.input.pagination).toEqual({ pageCursor: 'opaque-cursor', pageIndex: 1 });
	});

	it('rejects GraphQL errors and incomplete listing references', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({ errors: [{ message: 'invalid field' }] }))
			.mockResolvedValueOnce(Response.json({ data: { sellerListingSearch: { activeListings: {
				__typename: 'SellerListings', listings: [{ listingId: '1', listing: null }],
				pagination: { totalElements: 1, totalPages: 1 }
			} } } }));
		vi.stubGlobal('fetch', fetchMock);
		expect((await fetchListingSearchPage(locals, 'activeListings', 20)).ok).toBe(false);
		expect((await fetchListingSearchPage(locals, 'activeListings', 20)).ok).toBe(false);
	});

	it('groups GraphQL errors by field path without logging listing indexes', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
			data: { sellerListingSearch: { activeListings: { __typename: 'SellerListings' } } },
			errors: [
				{ message: 'Data unavailable', path: ['sellerListingSearch', 'activeListings', 'listings', 0, 'listing', 'sellerProduct'] },
				{ message: 'Data unavailable', path: ['sellerListingSearch', 'activeListings', 'listings', 42, 'listing', 'sellerProduct'] },
				{ message: 'Other error' }
			]
		})));
		expect((await fetchListingSearchPage(locals, 'activeListings', 200)).ok).toBe(false);
		expect(log).toHaveBeenCalledWith('eBay listing search GraphQL errors:', [
			{ message: 'Data unavailable', path: 'sellerListingSearch.activeListings.listings.[].listing.sellerProduct', count: 2 },
			{ message: 'Other error', path: '(not provided)', count: 1 }
		]);
	});

	it('accepts unavailable active condition labels while continuing to the next page', async () => {
		const first = listing('1', 0);
		const second = listing('2', 0);
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({
				data: { sellerListingSearch: { activeListings: {
					__typename: 'SellerListings', listings: [first],
					pagination: { totalElements: 2, totalPages: 2, nextCursor: '1' }
				} } },
				errors: [{ message: 'Data unavailable', path: [
					'sellerListingSearch', 'activeListings', 'listings', 0, 'listing', 'sellerProduct', 'itemCondition', 'displayName'
				] }]
			}))
			.mockResolvedValueOnce(searchPage('activeListings', [second], 2, 2, null));
		vi.stubGlobal('fetch', fetchMock);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const page = await fetchListingSearchPage(locals, 'activeListings', 200);
		expect(page.ok).toBe(true);
		if (!page.ok) throw new Error(page.message);
		expect(page.page.items[0]).toMatchObject({ ItemID: '1', Title: 'Listing 1' });
		expect(warn).toHaveBeenCalledOnce();
		expect(await fetchListingSearchPage(locals, 'activeListings', 200, {
			value: page.page.nextCursor!, index: 1, total: page.page.total, totalPages: page.page.totalPages
		})).toMatchObject({ ok: true, page: { items: [{ ItemID: '2' }], nextCursor: null } });
	});

	it('rejects mixed or unscoped condition errors and missing listing data', async () => {
		const conditionError = { message: 'Data unavailable', path: [
			'sellerListingSearch', 'activeListings', 'listings', 0, 'listing', 'sellerProduct', 'itemCondition', 'displayName'
		] };
		const data = { sellerListingSearch: { activeListings: {
			__typename: 'SellerListings', listings: [listing('1', 0)],
			pagination: { totalElements: 1, totalPages: 1, nextCursor: null }
		} } };
		vi.stubGlobal('fetch', vi.fn()
			.mockResolvedValueOnce(Response.json({ data, errors: [conditionError, { message: 'Other error' }] }))
			.mockResolvedValueOnce(Response.json({ data, errors: [{ ...conditionError, path: undefined }] }))
			.mockResolvedValueOnce(Response.json({ errors: [conditionError] })));
		for (let i = 0; i < 3; i++) {
			expect((await fetchListingSearchPage(locals, 'activeListings', 200)).ok).toBe(false);
		}
	});

	it('filters sold listings before paginating and forwards the next cursor', async () => {
		const first = Array.from({ length: 20 }, (_, i) => listing(String(i), i === 0 ? 1 : 0));
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(searchPage('endedListings', first, 22, 2, 'opaque-cursor'))
			.mockResolvedValueOnce(searchPage('endedListings', [listing('20', 0), listing('21', 0)], 22, 2, null));
		vi.stubGlobal('fetch', fetchMock);
		const result = await getMyEbaySellingUnsold(locals, 2);
		expect(result.status).toBe(200);
		if (!('data' in result)) throw new Error(result.message);
		expect(result.data.GetMyeBaySellingResponse.UnsoldList).toMatchObject({
			ItemArray: { Item: [{ ItemID: '21' }] },
			PaginationResult: { TotalNumberOfEntries: 21, TotalNumberOfPages: 2 }
		});
		expect(JSON.parse(fetchMock.mock.calls[1][1].body).variables.input.pagination).toEqual({ pageCursor: 'opaque-cursor', pageIndex: 1 });
	});

	it('rejects repeated pagination cursors', async () => {
		vi.stubGlobal('fetch', vi.fn()
			.mockResolvedValueOnce(searchPage('endedListings', [listing('1', 0)], 3, 3, 'opaque-cursor'))
			.mockResolvedValueOnce(searchPage('endedListings', [listing('2', 0)], 3, 3, 'opaque-cursor')));
		expect(await getMyEbaySellingUnsold(locals)).toMatchObject({ status: 502 });
	});

	it('rejects unknown sold quantities and incomplete ended pages', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(searchPage('endedListings', [listing('1', null)], 1, 1, null))
			.mockResolvedValueOnce(searchPage('endedListings', [listing('1', 0)], 2, 2, null));
		vi.stubGlobal('fetch', fetchMock);
		expect((await getMyEbaySellingUnsold(locals)).status).toBe(502);
		expect((await getMyEbaySellingUnsold(locals)).status).toBe(502);
	});

	it('rejects changing pagination totals rather than publishing an incomplete search', async () => {
		vi.stubGlobal('fetch', vi.fn()
			.mockResolvedValueOnce(searchPage('endedListings', [listing('1', 0)], 2, 2, '1'))
			.mockResolvedValueOnce(searchPage('endedListings', [listing('2', 0)], 3, 2, null)));
		expect((await getMyEbaySellingUnsold(locals)).status).toBe(502);
	});
});
