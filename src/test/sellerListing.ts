import type { SellerListing } from '../lib/server/ebaySellerListing';
const amount = (value: number) => ({ original: { value: String(value) } });

/** A copyable single-quantity fixed price listing, shaped like a `sellerListings` result. */
export function sellerListing(price = 100, listingId = 'item-1') {
	return {
		__typename: 'SingleSkuListing',
		listingId,
		marketplace: 'EBAY_US',
		inventoryTrackingBySku: false,
		sellerProduct: {
			title: 'Test item',
			description: '<p>Nice</p>',
			images: [
				{ ebayImageUrl: 'http://i.ebayimg.com/b.jpg', order: 2 },
				{ ebayImageUrl: 'https://i.ebayimg.com/a.jpg', order: 1 }
			],
			aspects: [{ name: 'Color', values: ['Blue'] }],
			categories: { primaryCategory: { categoryId: '123' } }
		},
		listingTerms: {
			listingFormat: 'FIXED_PRICE',
			lifecycleTerms: { startAt: '2026-01-02T00:00:00Z', listingStatus: 'ACTIVE', onHold: false },
			itemLocation: { country: 'US', postalCode: '02134' },
			listingFulfillmentTerms: {
				shippingTerms: { shippingBusinessPolicy: { businessPolicy: { businessPolicyId: '55' } } }
			}
		},
		items: [{
			itemTerms: {
				availability: { quantityAvailable: 1, quantitySold: 0 },
				pricingTerms: { fixedPrice: amount(price) }
			}
		}]
	} satisfies SellerListing;
}

export function sellerListingsResponse(listing: SellerListing) {
	return { data: { sellerListings: { __typename: 'ListingsSuccess', listings: [{ __typename: 'ListingSuccess', listing }] } } };
}
