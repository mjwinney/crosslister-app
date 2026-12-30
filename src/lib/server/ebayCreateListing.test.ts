import { describe, expect, it } from 'vitest';
import { buildCreateListingInput } from './ebayCreateListing';

const item = {
	Title: 'Shirt',
	Description: 'Blue shirt',
	ListingType: 'FixedPriceItem',
	Site: 'US',
	Quantity: '1',
	SellingStatus: { CurrentPrice: '100', QuantitySold: '0' },
	PrimaryCategory: { CategoryID: '123' },
	Country: 'US',
	PostalCode: '02134',
	PictureDetails: { PictureURL: ['https://i.ebayimg.com/a.jpg', 'http://i.ebayimg.com/b.jpg'] },
	ItemSpecifics: { NameValueList: { Name: 'Color', Value: 'Blue' } },
	BestOfferDetails: { BestOfferEnabled: 'true' },
	ListingDetails: { BestOfferAutoAcceptPrice: '90', MinimumBestOfferPrice: '60' },
	DispatchTimeMax: '1',
	ShippingDetails: {
		ShippingType: 'Flat',
		ShippingServiceOptions: { ShippingService: 'USPSPriority', ShippingServicePriority: '1', ShippingServiceCost: '7.5' },
		ExcludeShipToLocation: ['PO Box', 'Africa', 'CA']
	},
	ReturnPolicy: { ReturnsAcceptedOption: 'ReturnsAccepted', ReturnsWithinOption: 'Days_30', ShippingCostPaidByOption: 'Buyer' },
	ShippingPackageDetails: { ShippingPackage: 'USPSLargePack', WeightMajor: '1', WeightMinor: '4' }
};

function build(changes: Record<string, unknown> = {}, price = 90) {
	return buildCreateListingInput({ ...item, ...changes }, price, 'a'.repeat(32));
}

describe('buildCreateListingInput', () => {
	it('copies inline shipping and return settings and scales offer thresholds with the price', () => {
		const result = build();

		expect(result).toMatchObject({ ok: true, input: {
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
						excludedShipToLocations: [
							{ sellerShippingRegion: 'PO_BOX' }, { continent: 'AFRICA' }, { country: 'CA' }
						]
					}
				}
			}
		} });
	});

	it('uses business policy IDs instead of inline settings when the listing has them', () => {
		const result = build({ SellerProfiles: {
			SellerPaymentProfile: { PaymentProfileID: '1' },
			SellerReturnProfile: { ReturnProfileID: '2' },
			SellerShippingProfile: { ShippingProfileID: '3' }
		} });

		if (!result.ok) throw new Error(result.message);
		const terms = result.input.listingTerms as Record<string, unknown>;
		expect(terms.paymentTerms).toEqual({ businessPolicyId: '1' });
		expect(terms.returnTerms).toEqual({ businessPolicyId: '2' });
		expect(terms.fulfillmentTerms).toMatchObject({ shippingTerms: { businessPolicy: { businessPolicyId: '3' } } });
		expect(terms.fulfillmentTerms).not.toHaveProperty('shippingTerms.shippingServices');
	});

	it.each([
		['auctions', { ListingType: 'Chinese' }, 'fixed price'],
		['multiple quantity', { Quantity: '2' }, '1 available item'],
		['sold out listings', { SellingStatus: { CurrentPrice: '100', QuantitySold: '1' } }, '1 available item'],
		['variations', { Variations: { Variation: {} } }, 'variations'],
		['vehicle compatibility', { ItemCompatibilityList: { Compatibility: {} } }, 'compatibility'],
		['unknown shipping locations', { ShipToLocations: 'Narnia' }, 'Narnia'],
		['missing pictures', { PictureDetails: {} }, 'picture']
	])('rejects %s', (_label, changes, message) => {
		expect(build(changes)).toMatchObject({ ok: false, message: expect.stringContaining(message) });
	});
});
