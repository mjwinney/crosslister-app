import { describe, expect, it } from 'vitest';
import { sellerListing } from '../../test/sellerListing';
import { buildCreateListingInput } from './ebayCreateListing';
import type { SellerListing } from './ebaySellerListing';

const amount = (value: number) => ({ original: { value: String(value) } });

function inlineListing(): SellerListing {
	const listing = sellerListing();
	return {
		...listing,
		listingTerms: {
			...listing.listingTerms,
			bestOfferTerms: {
				acceptBestOffer: true,
				autoAcceptThresholdAmount: amount(90),
				autoDeclineThresholdAmount: amount(60)
			},
			listingFulfillmentTerms: {
				packageSpecifications: {
					listingPackageType: 'USPS_LARGE_PACK',
					listingUnitOfMeasure: 'ENGLISH',
					packageWeight: { majorUnit: 1, minorUnit: 4 }
				},
				shippingTerms: {
					handlingTimeDuration: 'DAYS_1',
					marketplaceShippingOptions: { shippingCostType: 'FLAT' },
					shippingServices: [
						{ rank: 1, shippingService: { shippingServiceCode: 'USPSPriority' }, shippingCostAmount: amount(7.5) }
					],
					excludedShipToLocations: [{ sellerShippingRegion: 'PO_BOX' }, { continent: null, country: 'CA' }]
				}
			},
			listingReturnTerms: {
				domesticReturnTerms: { returnAccepted: true, returnDuration: 'DAYS_30', returnShipmentInvoicee: 'Buyer' }
			}
		}
	};
}

function build(listing: SellerListing = inlineListing(), price = 90) {
	return buildCreateListingInput(listing, price, 'a'.repeat(32));
}

describe('buildCreateListingInput', () => {
	it('copies inline shipping and return settings and scales offer thresholds with the price', () => {
		expect(build()).toMatchObject({ ok: true, input: {
			product: {
				aspects: [{ name: 'Color', values: ['Blue'] }],
				imageUrls: ['https://i.ebayimg.com/a.jpg', 'https://i.ebayimg.com/b.jpg']
			},
			listingTerms: {
				bestOfferTerms: { bestOfferEnabled: true, autoAcceptThreshold: 81, autoDeclineThreshold: 54 },
				returnTerms: { domesticReturnTerms: {
					returnAccepted: true, returnDuration: 'DAYS_30', returnShipmentInvoicee: 'BUYER'
				} },
				fulfillmentTerms: {
					packageSpecifications: { packageType: 'USPS_LARGE_PACK', packageWeight: { majorUnit: 1, minorUnit: 4 } },
					shippingTerms: {
						handlingTimeDuration: 'DAYS_1',
						shippingServices: [{ shippingServiceCode: 'USPSPriority', rank: 1, shippingCost: 7.5 }],
						excludedShipToLocations: [{ sellerShippingRegion: 'PO_BOX' }, { country: 'CA' }]
					}
				}
			}
		} });
	});

	it('uses business policy IDs instead of inline settings when the listing has them', () => {
		const listing = inlineListing();
		listing.listingTerms!.listingPaymentTerms = { businessPolicy: { businessPolicyId: '1' } };
		listing.listingTerms!.listingReturnTerms!.businessPolicy = { businessPolicyId: '2' };
		listing.listingTerms!.listingFulfillmentTerms!.shippingTerms!.shippingBusinessPolicy =
			{ businessPolicy: { businessPolicyId: '3' } };

		const result = build(listing);

		if (!result.ok) throw new Error(result.message);
		const terms = result.input.listingTerms as Record<string, unknown>;
		expect(terms.paymentTerms).toEqual({ businessPolicyId: '1' });
		expect(terms.returnTerms).toEqual({ businessPolicyId: '2' });
		expect(terms.fulfillmentTerms).toMatchObject({ shippingTerms: { businessPolicy: { businessPolicyId: '3' } } });
		expect(terms.fulfillmentTerms).not.toHaveProperty('shippingTerms.shippingServices');
	});

	it.each<[string, (listing: SellerListing) => void, string]>([
		['auctions', (l) => { l.listingTerms!.listingFormat = 'AUCTION'; }, 'fixed price'],
		['multiple quantity', (l) => { l.items![0].itemTerms!.availability!.quantityAvailable = 2; }, '1 available item'],
		['variations', (l) => { l.__typename = 'VariationListing'; }, 'variations'],
		['vehicle compatibility', (l) => { l.sellerProduct!.includesCompatibilities = true; }, 'compatibility'],
		['regulatory data', (l) => { l.listingTerms!.regulatory = { repairIndexScore: 5 }; }, 'regulatory'],
		['flat shipping without a cost', (l) => {
			l.listingTerms!.listingFulfillmentTerms!.shippingTerms!.shippingServices![0].shippingCostAmount = null;
		}, 'no flat shipping cost'],
		['missing pictures', (l) => { l.sellerProduct!.images = []; }, 'picture']
	])('rejects %s', (_label, change, message) => {
		const listing = inlineListing();
		change(listing);

		expect(build(listing)).toMatchObject({ ok: false, message: expect.stringContaining(message) });
	});
});
