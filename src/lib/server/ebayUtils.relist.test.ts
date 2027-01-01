import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestMongo, startTestMongo, stopTestMongo } from '../../test/mongo';

// replaceEbayItemId talks to the database, so use the in-memory server rather than a real one.
await startTestMongo();
const { relistEbayItemsWithPriceChange } = await import('./ebayUtils');

const locals = { ebayAccessToken: 'token', session: { userId: 'user-1' } } as unknown as App.Locals;

let livePrice: number | string;
let liveTitle: string;
let liveType: string;
let descriptionXml: string;
let listingStatus: string | null;
let quantitySold: string | null;
let quantity: string;
let listingOnHold: boolean;
let calls: { name: string; body: string }[];
let getItemStatus: number;
let responses: Record<string, { body: string; status?: number }>;

beforeEach(() => {
	livePrice = 100;
	liveTitle = 'Test item';
	liveType = 'FixedPriceItem';
	descriptionXml = '&lt;p&gt;Nice&lt;/p&gt;';
	listingStatus = 'Active';
	quantitySold = '0';
	quantity = '1';
	listingOnHold = false;
	getItemStatus = 200;
	calls = [];
	responses = {};

	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init: { headers: Record<string, string>; body: string }) => {
			const name = init.headers['X-EBAY-API-CALL-NAME']
				?? (init.body.includes('createListing(') ? 'createListing' : 'endListing');
			calls.push({ name, body: init.body });

			if (responses[name]) {
				return new Response(responses[name].body, { status: responses[name].status });
			}
			if (name === 'GetItem') {
				const xml = `<GetItemResponse><Ack>Success</Ack><Item><Title>${liveTitle}</Title><SellingStatus><CurrentPrice currencyID="USD">${livePrice}</CurrentPrice>${listingStatus === null ? '' : `<ListingStatus>${listingStatus}</ListingStatus>`}${quantitySold === null ? '' : `<QuantitySold>${quantitySold}</QuantitySold>`}${listingOnHold ? '<ListingOnHold>true</ListingOnHold>' : ''}</SellingStatus>
					<ListingType>${liveType}</ListingType><Site>US</Site><Quantity>${quantity}</Quantity><Description>${descriptionXml}</Description>
					<PrimaryCategory><CategoryID>123</CategoryID></PrimaryCategory><Country>US</Country><PostalCode>02134</PostalCode>
					<PictureDetails><PictureURL>https://i.ebayimg.com/a.jpg</PictureURL></PictureDetails>
					<SellerProfiles><SellerShippingProfile><ShippingProfileID>55</ShippingProfileID></SellerShippingProfile></SellerProfiles></Item></GetItemResponse>`;
				return new Response(xml, { status: getItemStatus });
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
		getItemStatus = 500;

		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 5);

		expect(result.status).toBe(400);
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
	});

	it.each([['0'], ['not-a-number']])('fails without adding a listing for a live price of %s', async (price) => {
		livePrice = price;

		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 5);

		expect(result.status).toBe(400);
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
	});

	it.each(['Ended', 'Completed', 'CustomCode', null])(
		'does not end or recreate a listing with status %s',
		async (status) => {
			listingStatus = status;
			const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);
			expect(result).toMatchObject({ status: 400, message: expect.stringContaining('not Active') });
			expect(calls.map((call) => call.name)).toEqual(['GetItem']);
		}
	);

	it.each(['1', '2'])('does not relist a listing with %s previously sold', async (sold) => {
		quantitySold = sold;
		quantity = String(Number(sold) + 1);
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);
		expect(result).toMatchObject({ status: 400, message: expect.stringContaining('already sold') });
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
	});

	it('does not relist a listing on hold', async () => {
		listingOnHold = true;
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0))
			.toMatchObject({ status: 400, message: expect.stringContaining('on hold') });
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
	});

	it('does not relist an active listing without an available unit', async () => {
		quantity = '0';
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0))
			.toMatchObject({ status: 400, message: expect.stringContaining('1 available item') });
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
	});

	it.each([null, '', '-1', 'invalid'])('does not relist when quantity sold is %s', async (sold) => {
		quantitySold = sold;
		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);
		expect(result).toMatchObject({ status: 400, message: expect.stringContaining('valid quantity sold') });
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
	});
});

describe('relist eBay failure details', () => {
	it('preserves GetItem errors returned with HTTP 200', async () => {
		responses.GetItem = {
			body: '<GetItemResponse><Ack>Failure</Ack><Errors><ErrorCode>123</ErrorCode><LongMessage>Unknown item.</LongMessage></Errors></GetItemResponse>'
		};

		const result = await relistEbayItemsWithPriceChange(locals, 'item-1', 0);

		expect(result).toMatchObject({ status: 400, message: expect.stringContaining('GetItem failed (HTTP 200)') });
		if (!('message' in result)) throw new Error('Expected failure');
		expect(result.message).toContain('Unknown item.');
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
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
		liveType = 'Chinese';

		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			status: 400,
			message: expect.stringContaining('was not relisted and is still live: only fixed price')
		});
		expect(calls.map((call) => call.name)).toEqual(['GetItem']);
	});

	it('preserves a network error and reports when no eBay details were returned', async () => {
		vi.mocked(fetch).mockRejectedValueOnce(new Error('connection reset'));
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({
			message: 'GetItem request failed: connection reset'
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
		expect(calls.map((call) => call.name)).toEqual(['GetItem', 'endListing']);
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
		expect(calls.map((call) => call.name)).toEqual(['GetItem', 'endListing']);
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
		expect(calls.map((call) => call.name)).toEqual(['GetItem', 'endListing']);
	});

	it('accepts an endListing warning before creating the replacement', async () => {
		responses.endListing = { body: JSON.stringify({ data: { endListing: {
			__typename: 'EndListingSuccess', listing: { listingId: 'item-1' }, warnings: [{ warningCode: 'WARNING' }]
		} } }) };
		expect(await relistEbayItemsWithPriceChange(locals, 'item-1', 0)).toMatchObject({ status: 200 });
		expect(calls.map((call) => call.name)).toEqual(['GetItem', 'endListing', 'createListing']);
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
		expect(calls.map((call) => call.name)).toEqual(['GetItem', 'endListing']);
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
		expect(calls.map((call) => call.name)).toEqual(['GetItem', 'endListing', 'createListing']);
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
		['CDATA', '<![CDATA[First line\nSecond line\n\nLast line]]>', 'First line<br>Second line<br><br>Last line'],
		['XML character references', 'First line&#13;&#10;Second line&#10;Last line', 'First line<br>Second line<br>Last line'],
		['HTML', '&lt;div&gt;First line&lt;br&gt;Second line&lt;/div&gt;\n&lt;p&gt;Last line&lt;/p&gt;', '<div>First line<br>Second line</div>\n<p>Last line</p>']
	])('preserves %s description formatting in the replacement', async (_label, xml, expected) => {
		descriptionXml = xml;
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
