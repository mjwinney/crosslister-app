import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestMongo, startTestMongo, stopTestMongo } from '../../test/mongo';
import { sellerListing, sellerListingsResponse } from '../../test/sellerListing';

// replaceEbayItemId talks to the database, so use the in-memory server rather than a real one.
await startTestMongo();
const { relistEbayItemsWithPriceChange } = await import('./ebayUtils');

const locals = { ebayAccessToken: 'token', session: { userId: 'user-1' } } as unknown as App.Locals;

let livePrice: number | string;
let liveTitle: string;
let liveFormat: string;
let description: string;
let listingStatus: string | null;
let quantitySold: number | null;
let quantity: number;
let listingOnHold: boolean;
let calls: { name: string; body: string }[];
let sellerListingsStatus: number;
let responses: Record<string, { body: string; status?: number }>;

beforeEach(() => {
	livePrice = 100;
	liveTitle = 'Test item';
	liveFormat = 'FIXED_PRICE';
	description = '<p>Nice</p>';
	listingStatus = 'ACTIVE';
	quantitySold = 0;
	quantity = 1;
	listingOnHold = false;
	sellerListingsStatus = 200;
	calls = [];
	responses = {};

	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init: { headers: Record<string, string>; body: string }) => {
			const name = ['sellerListings', 'createListing', 'endListing']
				.find((operation) => init.body.includes(`${operation}(`))!;
			calls.push({ name, body: init.body });

			if (responses[name]) {
				return new Response(responses[name].body, { status: responses[name].status });
			}
			if (name === 'sellerListings') {
				const listing = sellerListing();
				listing.sellerProduct.title = liveTitle;
				listing.sellerProduct.description = description;
				listing.listingTerms.listingFormat = liveFormat;
				Object.assign(listing.listingTerms.lifecycleTerms, { listingStatus, onHold: listingOnHold });
				Object.assign(listing.items[0].itemTerms.availability, { quantityAvailable: quantity, quantitySold });
				listing.items[0].itemTerms.pricingTerms.fixedPrice.original.value = String(livePrice);
				if (liveFormat === 'AUCTION') {
					Object.assign(listing.items[0].itemTerms.pricingTerms, {
						auctionPrice: { startingBidPrice: { original: { value: String(livePrice) } } }
					});
				}
				return Response.json(sellerListingsResponse(listing), { status: sellerListingsStatus });
			}
			if (name === 'createListing') {
				return Response.json({ data: { createListing: {
					__typename: 'CreateListingSuccess', listing: { listingId: '999' }
				} } });
			}
			return Response.json({ data: { endListing: {
				__typename: 'EndListingSuccess', listing: { listingId: 'item-1' }, warnings: []
			} } });
		})
	);
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await clearTestMongo();
});
afterAll(stopTestMongo);

function createInput() {
	return JSON.parse(calls.find((call) => call.name === 'createListing')!.body).variables.input;
}

function createPrice(): number {
	return createInput().listingItems.items[0].itemTerms.pricingTerms.fixedPrice;
}

describe('relistEbayItemsWithPriceChange validation', () => {
	it.each([
		['a negative discount (price increase)', -1],
		['a discount over 50', 51],
		['a decimal discount', 2.5],
		['NaN', NaN]
	])('rejects %s without calling eBay', async (_name, percent) => {
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', percent);

		expect(result.status).toBe(400);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('rejects an invalid discount pair without calling eBay', async () => {
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 20, { maxPercent: 10 });

		expect(result.status).toBe(400);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('rejects a zero discount when discount options are supplied', async () => {
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0, { maxPercent: 20 });

		expect(result.status).toBe(400);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('fails without adding a listing when the live item cannot be fetched', async () => {
		sellerListingsStatus = 500;

		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 5);

		expect(result.status).toBe(400);
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});

	it.each([['0'], ['not-a-number']])('fails without adding a listing for a live price of %s', async (price) => {
		livePrice = price;

		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 5);

		expect(result.status).toBe(400);
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});

	it.each(['ENDED', 'SCHEDULED', null])(
		'does not end or recreate a listing with status %s',
		async (status) => {
			listingStatus = status;
			const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);
			expect(result).toMatchObject({ status: 400, message: expect.stringContaining('not ACTIVE') });
			expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
		}
	);

	it.each([1, 2])('does not relist a listing with %s previously sold', async (sold) => {
		quantitySold = sold;
		quantity = sold + 1;
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);
		expect(result).toMatchObject({ status: 400, message: expect.stringContaining('already sold') });
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});

	it('does not relist a listing on hold', async () => {
		listingOnHold = true;
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0))
			.toMatchObject({ status: 400, message: expect.stringContaining('on hold') });
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});

	it('does not relist an active listing without an available unit', async () => {
		quantity = 0;
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0))
			.toMatchObject({ status: 400, message: expect.stringContaining('1 available item') });
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});

	it.each([null, -1, 1.5])('does not relist when quantity sold is %s', async (sold) => {
		quantitySold = sold;
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);
		expect(result).toMatchObject({ status: 400, message: expect.stringContaining('valid quantity sold') });
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});
});

describe('relist eBay failure details', () => {
	it('preserves sellerListings errors returned with HTTP 200', async () => {
		responses.sellerListings = { body: JSON.stringify({ errors: [{ message: 'Unknown item.' }] }) };

		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);

		expect(result).toMatchObject({ status: 400, message: expect.stringContaining('sellerListings returned errors: Unknown item.') });
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});

	it('does not copy a listing that eBay only partially returned', async () => {
		responses.sellerListings = { body: JSON.stringify({
			...sellerListingsResponse(sellerListing()), errors: [{ message: 'Field failed' }]
		}) };

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0))
			.toMatchObject({ status: 400, message: expect.stringContaining('Field failed') });
		expect(calls.map((call) => call.name)).toEqual(['sellerListings']);
	});

	it('keeps createListing validation details for the database', async () => {
		responses.createListing = { body: JSON.stringify({ data: { createListing: {
			__typename: 'CreateListingValidationError', errorCode: 'LSTNG_VALIDATION', errorMessage: 'Unable to create.',
			violations: [{ inputPath: 'product.title', violationCode: 'TITLE_BAD', violationDescription: 'Choose another title.' }]
		} } }) };

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400,
			message: expect.stringContaining('LSTNG_VALIDATION; Unable to create.; TITLE_BAD product.title Choose another title.'),
			requiresManualReview: true
		});
	});

	it.each([
		['HTTP failure', 503, 'unavailable', 'HTTP 503: unavailable'],
		['GraphQL errors', 200, JSON.stringify({ errors: [{ message: 'Unknown field' }] }), 'Unknown field'],
		['invalid JSON', 200, 'invalid JSON', 'request failed'],
		['missing listing ID', 200, JSON.stringify({ data: { createListing: { __typename: 'CreateListingSuccess' } } }), 'unconfirmed']
	])('requires review when createListing returns %s', async (_label, status, body, detail) => {
		responses.createListing = { status, body };

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400,
			message: expect.stringContaining(detail),
			requiresManualReview: true
		});
	});

	it('leaves an unsupported listing live', async () => {
		liveFormat = 'AUCTION';

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400,
			message: expect.stringContaining('was not relisted and is still live: only fixed price')
		});
		// The second lookup fetches auction data; nothing is ended or created.
		expect(calls.map((call) => call.name)).toEqual(['sellerListings', 'sellerListings']);
	});

	it('preserves a network error and reports when no eBay details were returned', async () => {
		vi.mocked(fetch).mockRejectedValueOnce(new Error('connection reset'));
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			message: 'sellerListings request failed: connection reset'
		});

	});

	it('stops before creating a replacement when endListing reports a validation error', async () => {
		responses.endListing = { body: JSON.stringify({ data: { endListing: {
			__typename: 'EndListingValidationError', errorCode: 'INVALID_LISTING',
			violations: [{ violationCode: 'CANNOT_END' }]
		} } }) };

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400,
			message: expect.stringContaining('INVALID_LISTING (CANNOT_END)')
		});
		expect(calls.map((call) => call.name)).toEqual(['sellerListings', 'endListing']);
	});

	it('includes eBay validation descriptions and does not create a replacement', async () => {
		responses.endListing = { body: JSON.stringify({ data: { endListing: {
			__typename: 'EndListingValidationError', errorCode: 'LSTNG_END_VALIDATION_ERROR',
			errorMessage: 'Unable to end listing.',
			violations: [{ violationCode: 'LSTNG_USER_NOT_SELLER', violationDescription: 'Seller does not match.' }]
		} } }) };

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400,
			message: 'eBay endListing validation failed: LSTNG_END_VALIDATION_ERROR (LSTNG_USER_NOT_SELLER): Unable to end listing.; Seller does not match.'
		});
					expect(calls.map((call) => call.name)).toEqual(['sellerListings', 'endListing']);
		const request = JSON.parse(calls[1].body);
		expect(request.query).toContain('errorCode errorMessage violations { violationCode violationDescription }');
	});

	it('requires review when the endListing request loses its response', async () => {
		const defaultFetch = vi.mocked(fetch).getMockImplementation()!;
		vi.mocked(fetch)
			.mockImplementationOnce(defaultFetch)
			.mockRejectedValueOnce(new Error('connection reset'));

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400,
			message: expect.stringContaining('Whether listing item-1 was ended could not be confirmed'),
			requiresManualReview: true
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('preserves GraphQL error messages for later diagnosis', async () => {
		responses.endListing = { body: JSON.stringify({ errors: [{ message: 'GraphQL execution failed' }] }) };

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			message: expect.stringContaining('GraphQL execution failed'),
			requiresManualReview: true
		});
		expect(calls.map((call) => call.name)).toEqual(['sellerListings', 'endListing']);
	});

	it('accepts an endListing warning before creating the replacement', async () => {
		responses.endListing = { body: JSON.stringify({ data: { endListing: {
			__typename: 'EndListingSuccess', listing: { listingId: 'item-1' }, warnings: [{ warningCode: 'WARNING' }]
		} } }) };
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({ status: 200 });
		expect(calls.map((call) => call.name)).toEqual(['sellerListings', 'endListing', 'createListing']);
	});

	it.each([
		['HTTP failure', 503, 'unavailable'],
		['GraphQL errors with partial success', 200, JSON.stringify({
			errors: [{ message: 'execution failed' }],
			data: { endListing: { __typename: 'EndListingSuccess', listing: { listingId: 'item-1' } } }
		})],
		['invalid JSON', 200, 'invalid JSON'],
		['missing result', 200, JSON.stringify({ data: { endListing: null } })],
		['unexpected listing', 200, JSON.stringify({ data: { endListing: {
			__typename: 'EndListingSuccess', listing: { listingId: 'different' }
		} } })],
		['unknown result', 200, JSON.stringify({ data: { endListing: { __typename: 'OtherError' } } })]
	])('requires review and does not add a replacement for %s', async (_label, status, body) => {
		responses.endListing = { status, body };
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400, requiresManualReview: true
		});
		expect(calls.map((call) => call.name)).toEqual(['sellerListings', 'endListing']);
	});

	it('sends the selected end reason and listing ID as GraphQL variables', async () => {
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({ status: 200 });
		const request = JSON.parse(calls.find((call) => call.name === 'endListing')!.body);
		expect(request.query).toContain('endListing(input: $input)');
		expect(request.variables.input).toEqual({ listingIdentifier: { listingId: 'item-1' }, endListingReason: 'NOT_AVAILABLE' });
		expect(vi.mocked(fetch).mock.calls[1][1]?.headers).toMatchObject({
			Authorization: 'Bearer token',
			'Content-Type': 'application/json'
		});
	});
});

describe('relistEbayItemsWithPriceChange without discount options', () => {
	it('keeps the price when the discount is 0', async () => {
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);

		expect(result).toMatchObject({ status: 200, data: { newItemId: '999', newPrice: 100 } });
		expect(createPrice()).toBe(100);
		expect(calls.map((call) => call.name)).toEqual(['sellerListings', 'endListing', 'createListing']);
		expect(createInput()).toMatchObject({
			marketplace: 'EBAY_US',
			inventoryTrackingBySku: false,
			product: { title: 'Test item', description: '<p>Nice</p>' },
			listingTerms: {
				itemLocation: { country: 'US', postalCode: '02134' },
				fulfillmentTerms: { shippingTerms: { businessPolicy: { businessPolicyId: '55' } } }
			}
		});
	});

	it('preserves a fire icon already present in the title', async () => {
		liveTitle = 'Test item 🔥';
		await relistEbayItemsWithPriceChange(locals, 'item-1', 0);
		expect(createInput().product.title).toBe('Test item 🔥');
	});

	it.each([
		['plain text', 'First line\r\nSecond line\n\nLast line', 'First line<br>Second line<br><br>Last line'],
		['HTML', '<div>First line<br>Second line</div>\n<p>Last line</p>', '<div>First line<br>Second line</div>\n<p>Last line</p>']
	])('preserves %s description formatting in the replacement', async (_label, source, expected) => {
		description = source;
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({ status: 200 });
		expect(createInput().product.description).toBe(expected);
	});

	it('applies a plain discount to the live price', async () => {
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 10);

		expect(result).toMatchObject({ status: 200, data: { newPrice: 90 } });
		expect(createPrice()).toBe(90);
	});

	it('allows the maximum discount of 50', async () => {
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 50);

		expect(result).toMatchObject({ status: 200, data: { newPrice: 50 } });
	});
});

describe('relistEbayItemsWithPriceChange with discount options', () => {
	async function relist(live: number, options: { maxPercent: number; basePrice?: number | null; lastPrice?: number | null }, percent = 5) {
		livePrice = live;
		return relistEbayItemsWithPriceChange(locals, 'item-1', percent, options);
	}

	it('captures the live price as the base on the first discounted relist', async () => {
		const result = await relist(100, { maxPercent: 20 });

		expect(result).toMatchObject({ status: 200, data: { newPrice: 95, basePrice: 100 } });
		expect(createPrice()).toBe(95);
	});

	it('discounts the current price on later relists and keeps the base', async () => {
		const result = await relist(95, { maxPercent: 20, basePrice: 100, lastPrice: 95 });

		expect(result).toMatchObject({ status: 200, data: { newPrice: 90.25, basePrice: 100 } });
	});

	it('stops at the floor and keeps relisting at the floor price', async () => {
		const clamped = await relist(81.45, { maxPercent: 20, basePrice: 100, lastPrice: 81.45 });
		expect(clamped).toMatchObject({ data: { newPrice: 80, basePrice: 100 } });

		const atFloor = await relist(80, { maxPercent: 20, basePrice: 100, lastPrice: 80 });
		expect(atFloor).toMatchObject({ data: { newPrice: 80, basePrice: 100 } });
	});

	it('ends exactly at the maximum when the discount does not divide it (10 / 15)', async () => {
		const first = await relist(100, { maxPercent: 15 }, 10);
		expect(first).toMatchObject({ data: { newPrice: 90, basePrice: 100 } });

		const second = await relist(90, { maxPercent: 15, basePrice: 100, lastPrice: 90 }, 10);
		expect(second).toMatchObject({ data: { newPrice: 85, basePrice: 100 } });

		const third = await relist(85, { maxPercent: 15, basePrice: 100, lastPrice: 85 }, 10);
		expect(third).toMatchObject({ data: { newPrice: 85, basePrice: 100 } });
	});

	it('resets the base to the live price after a manual price edit', async () => {
		const result = await relist(200, { maxPercent: 20, basePrice: 100, lastPrice: 95 });

		expect(result).toMatchObject({ status: 200, data: { newPrice: 190, basePrice: 200 } });
	});

	it('resets the base when only the base is missing', async () => {
		const result = await relist(95, { maxPercent: 20, basePrice: null, lastPrice: 95 });

		expect(result).toMatchObject({ data: { basePrice: 95, newPrice: 90.25 } });
	});
});
