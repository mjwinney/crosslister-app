/** Single listing retrieval with the Listing API `sellerListings` query. */
import { env } from '$env/dynamic/private';

type Maybe<T> = T | null | undefined;
type Money = Maybe<{ original?: Maybe<{ value?: Maybe<string | number> }> }>;
export type ShippingLocation = { continent?: Maybe<string>; country?: Maybe<string>; sellerShippingRegion?: Maybe<string> };
type ShippingOptions = Maybe<{
	shippingCostType?: Maybe<string>;
	shippingPreference?: Maybe<{
		combinedShippingRuleId?: Maybe<string>;
		promotionalShipping?: Maybe<boolean>;
		shippingRateTableId?: Maybe<string>;
	}>;
}>;
export type ReturnDetails = Maybe<{
	returnAccepted?: Maybe<boolean>;
	listingRefundMethod?: Maybe<string>;
	returnDuration?: Maybe<string>;
	returnShipmentInvoicee?: Maybe<string>;
}>;
type PolicyReference = Maybe<{ businessPolicyId?: Maybe<string> }>;

export type SellerListingItem = {
	sku?: Maybe<string>;
	itemSellerProduct?: Maybe<{
		productIdentifiers?: Maybe<{
			ebayProduct?: Maybe<{ epid?: Maybe<string> }>;
			globalIdentifiers?: Maybe<{ upc?: Maybe<string>; ean?: Maybe<string>; isbn?: Maybe<string> }>;
		}>;
	}>;
	itemTerms?: Maybe<{
		availability?: Maybe<{ quantityAvailable?: Maybe<number>; quantitySold?: Maybe<number> }>;
		pricingTerms?: Maybe<{
			fixedPrice?: Money;
			auctionPrice?: Maybe<{ startingBidPrice?: Money }>;
			marketingPrice?: Maybe<{ originalRetailPrice?: Money; minimumAdvertisedPrice?: Money }>;
		}>;
	}>;
	auctionDataSummary?: Maybe<{ leadingBid?: Maybe<{ bidAmount?: Money }> }>;
};

export type SellerListing = {
	__typename?: string;
	listingId: string;
	marketplace?: Maybe<string>;
	inventoryTrackingBySku?: Maybe<boolean>;
	sellerProduct?: Maybe<{
		title?: Maybe<string>;
		description?: Maybe<string>;
		images?: Maybe<{ ebayImageUrl?: Maybe<string>; externalImageUrl?: Maybe<string>; order?: Maybe<number> }[]>;
		aspects?: Maybe<{ name?: Maybe<string>; values?: Maybe<string[]> }[]>;
		categories?: Maybe<{
			primaryCategory?: Maybe<{
				categoryId?: Maybe<string>;
				name?: Maybe<string>;
				ancestors?: Maybe<{ name?: Maybe<string> }[]>;
			}>;
			secondaryCategory?: Maybe<{ categoryId?: Maybe<string> }>;
			storePrimaryCategory?: Maybe<{ id?: Maybe<string> }>;
			storeSecondaryCategory?: Maybe<{ id?: Maybe<string> }>;
		}>;
		itemCondition?: Maybe<{
			itemConditionId?: Maybe<string>;
			conditionDescription?: Maybe<string>;
			conditionDescriptors?: Maybe<unknown[]>;
		}>;
		videos?: Maybe<{ videoId?: Maybe<string> }[]>;
		includesCompatibilities?: Maybe<boolean>;
		motorVehicleIdentifier?: Maybe<{ vin?: Maybe<string>; vrm?: Maybe<string> }>;
	}>;
	listingTerms?: Maybe<{
		listingFormat?: Maybe<string>;
		lifecycleTerms?: Maybe<{
			startAt?: Maybe<string>;
			actualEndAt?: Maybe<string>;
			scheduledEndAt?: Maybe<string>;
			listingStatus?: Maybe<string>;
			onHold?: Maybe<boolean>;
		}>;
		itemLocation?: Maybe<{ country?: Maybe<string>; postalCode?: Maybe<string>; location?: Maybe<string> }>;
		bestOfferTerms?: Maybe<{
			acceptBestOffer?: Maybe<boolean>;
			autoAcceptThresholdAmount?: Money;
			autoDeclineThresholdAmount?: Money;
		}>;
		listingFulfillmentTerms?: Maybe<{
			digitalDeliverySupported?: Maybe<boolean>;
			globalShippingSupported?: Maybe<boolean>;
			freeShippingAvailable?: Maybe<boolean>;
			packageSpecifications?: Maybe<{
				irregularPackage?: Maybe<boolean>;
				listingPackageType?: Maybe<string>;
				listingUnitOfMeasure?: Maybe<string>;
				packageDimensions?: Maybe<{ length?: Maybe<number>; width?: Maybe<number>; height?: Maybe<number> }>;
				packageWeight?: Maybe<{ majorUnit?: Maybe<number>; minorUnit?: Maybe<number> }>;
			}>;
			shippingTerms?: Maybe<{
				buyerResponsibleForShipping?: Maybe<boolean>;
				handlingTimeDuration?: Maybe<string>;
				includedShipToLocations?: Maybe<ShippingLocation[]>;
				excludedShipToLocations?: Maybe<ShippingLocation[]>;
				marketplaceShippingOptions?: ShippingOptions;
				nonMarketplaceShippingOptions?: ShippingOptions;
				shippingBusinessPolicy?: Maybe<{
					businessPolicy?: PolicyReference;
					overrideShippingOptions?: Maybe<{
						rank?: Maybe<number>;
						internationalShippingOption?: Maybe<boolean>;
						shippingCostAmount?: Money;
						additionalUnitShippingCostAmount?: Money;
					}[]>;
				}>;
				shippingServices?: Maybe<{
					rank?: Maybe<number>;
					shippingService?: Maybe<{ shippingServiceCode?: Maybe<string> }>;
					shippingCostAmount?: Money;
					additionalUnitShippingCostAmount?: Money;
					listingPackageHandlingCost?: Money;
					includedShipToLocations?: Maybe<ShippingLocation[]>;
				}[]>;
			}>;
		}>;
		listingReturnTerms?: Maybe<{
			businessPolicy?: PolicyReference;
			returnInstructions?: Maybe<string>;
			domesticReturnTerms?: ReturnDetails;
			internationalReturnTerms?: ReturnDetails;
		}>;
		listingPaymentTerms?: Maybe<{ businessPolicy?: PolicyReference }>;
		hideParticipation?: Maybe<boolean>;
		internationalSiteVisibility?: Maybe<string[]>;
		buyerRestrictions?: Maybe<{ quantityLimitPerBuyer?: Maybe<number>; disableBuyerRestrictions?: Maybe<boolean> }>;
		charity?: Maybe<{
			donationPercentage?: Maybe<number>;
			charityOrganization?: Maybe<{ charityOrganizationId?: Maybe<string> }>;
		}>;
		taxTerms?: Maybe<{
			salesTaxTableUsed?: Maybe<boolean>;
			salesTaxPercentage?: Maybe<number | string>;
			salesTaxJurisdictionId?: Maybe<string>;
			salesTaxApplicableToShipping?: Maybe<boolean>;
			vatPercentage?: Maybe<number | string>;
		}>;
		visualEnhancements?: Maybe<{ subtitle?: Maybe<string>; galleryPlus?: Maybe<boolean>; boldTitle?: Maybe<boolean> }>;
		lotSize?: Maybe<number>;
		regulatory?: Maybe<Record<string, unknown>>;
	}>;
	items?: Maybe<SellerListingItem[]>;
};

// `prelisting` fetches crosslisting details; `full` adds everything needed to copy an eBay listing.
export type ListingDetail = 'summary' | 'prelisting' | 'full';

export type SellerListingResult =
	| { ok: true; listing: SellerListing }
	| { ok: false; status: number; message: string };

const AMOUNT = '{ original { value } }';
const LOCATION = '{ continent country sellerShippingRegion }';
const SHIPPING_OPTIONS = '{ shippingCostType shippingPreference { combinedShippingRuleId promotionalShipping shippingRateTableId } }';
const RETURN_DETAILS = '{ returnAccepted listingRefundMethod returnDuration returnShipmentInvoicee }';
const AUCTION_FIELDS = `listingId items { auctionDataSummary { leadingBid { bidAmount ${AMOUNT} } } }`;

const SUMMARY_FIELDS = `
	listingId
	sellerProduct { title images { ebayImageUrl externalImageUrl order } }
	listingTerms { listingFormat lifecycleTerms { startAt actualEndAt scheduledEndAt } }
	items { itemTerms { pricingTerms { fixedPrice ${AMOUNT} auctionPrice { startingBidPrice ${AMOUNT} } } } }`;

const PRELISTING_FIELDS = `
	listingId
	sellerProduct {
		title description
		images { ebayImageUrl externalImageUrl order }
		itemCondition { itemConditionId }
		categories { primaryCategory { categoryId name ancestors { name } } }
	}
	listingTerms { listingFormat }
	items { itemTerms { pricingTerms { fixedPrice ${AMOUNT} auctionPrice { startingBidPrice ${AMOUNT} } } } }`;

const FULL_FIELDS = `
	listingId
	marketplace
	inventoryTrackingBySku
	sellerProduct {
		title
		description
		images { ebayImageUrl externalImageUrl order }
		aspects { name values }
		categories {
			primaryCategory { categoryId name ancestors { name } }
			secondaryCategory { categoryId }
			storePrimaryCategory { id }
			storeSecondaryCategory { id }
		}
		itemCondition { itemConditionId conditionDescription conditionDescriptors { __typename } }
		videos { videoId }
		includesCompatibilities
		motorVehicleIdentifier { vin vrm }
	}
	listingTerms {
		listingFormat
		lifecycleTerms { startAt actualEndAt scheduledEndAt listingStatus onHold }
		itemLocation { country postalCode location }
		bestOfferTerms { acceptBestOffer autoAcceptThresholdAmount ${AMOUNT} autoDeclineThresholdAmount ${AMOUNT} }
		listingFulfillmentTerms {
			digitalDeliverySupported
			globalShippingSupported
			freeShippingAvailable
			packageSpecifications {
				irregularPackage listingPackageType listingUnitOfMeasure
				packageDimensions { length width height }
				packageWeight { majorUnit minorUnit }
			}
			shippingTerms {
				buyerResponsibleForShipping
				handlingTimeDuration
				includedShipToLocations ${LOCATION}
				excludedShipToLocations ${LOCATION}
				marketplaceShippingOptions ${SHIPPING_OPTIONS}
				nonMarketplaceShippingOptions ${SHIPPING_OPTIONS}
				shippingBusinessPolicy {
					businessPolicy { businessPolicyId }
					overrideShippingOptions {
						rank internationalShippingOption shippingCostAmount ${AMOUNT} additionalUnitShippingCostAmount ${AMOUNT}
					}
				}
				shippingServices {
					rank
					shippingService { shippingServiceCode }
					shippingCostAmount ${AMOUNT}
					additionalUnitShippingCostAmount ${AMOUNT}
					listingPackageHandlingCost ${AMOUNT}
					includedShipToLocations ${LOCATION}
				}
			}
		}
		listingReturnTerms {
			businessPolicy { businessPolicyId }
			returnInstructions
			domesticReturnTerms ${RETURN_DETAILS}
			internationalReturnTerms ${RETURN_DETAILS}
		}
		listingPaymentTerms { businessPolicy { businessPolicyId } }
		hideParticipation
		internationalSiteVisibility
		buyerRestrictions { quantityLimitPerBuyer disableBuyerRestrictions }
		charity { donationPercentage charityOrganization { charityOrganizationId } }
		taxTerms { salesTaxTableUsed salesTaxPercentage salesTaxJurisdictionId salesTaxApplicableToShipping vatPercentage }
		visualEnhancements { subtitle galleryPlus boldTitle }
		lotSize
		regulatory {
			documents { __typename }
			energyEfficiencyLabel { __typename }
			hazardousMaterial { __typename }
			manufacturer { __typename }
			productSafety { __typename }
			repairIndexScore
			responsiblePersons { __typename }
		}
	}
	items {
		sku
		itemSellerProduct { productIdentifiers { ebayProduct { epid } globalIdentifiers { upc ean isbn } } }
		itemTerms {
			availability { quantityAvailable quantitySold }
			pricingTerms {
				fixedPrice ${AMOUNT}
				auctionPrice { startingBidPrice ${AMOUNT} }
				marketingPrice { originalRetailPrice ${AMOUNT} minimumAdvertisedPrice ${AMOUNT} }
			}
		}
	}`;

function queryFor(fields: string): string {
	return `query SellerListing($input: SellerListingsInput!) {
		sellerListings(input: $input) {
			__typename
			... on ListingsSuccess {
				listings {
					__typename
					... on ListingSuccess {
						listing {
							__typename
							... on SingleSkuListing { ${fields} }
							... on VariationListing { ${fields} }
						}
					}
				}
			}
		}
	}`;
}

export function listingImageUrls(listing: SellerListing): string[] {
	return [...(listing.sellerProduct?.images ?? [])]
		.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
		.flatMap((image) => image.ebayImageUrl || image.externalImageUrl || []);
}

// The fixed price, or for auctions the leading bid (starting price when there are no bids).
export function listingPrice(listing: SellerListing): number | undefined {
	const item = listing.items?.[0];
	const pricing = item?.itemTerms?.pricingTerms;
	const amount = listing.listingTerms?.listingFormat === 'AUCTION'
		? item?.auctionDataSummary?.leadingBid?.bidAmount ?? pricing?.auctionPrice?.startingBidPrice
		: pricing?.fixedPrice;
	const value = amount?.original?.value;
	return value == null || value === '' || !Number.isFinite(Number(value)) ? undefined : Number(value);
}

export function listingEndTime(listing: SellerListing): string | undefined {
	const lifecycle = listing.listingTerms?.lifecycleTerms;
	return lifecycle?.actualEndAt ?? lifecycle?.scheduledEndAt ?? undefined;
}

// Colon separated path from the top level category down, e.g. "Electronics:Cameras & Photo".
export function listingCategoryName(listing: SellerListing): string {
	const category = listing.sellerProduct?.categories?.primaryCategory;
	// eBay lists ancestors starting with the immediate parent.
	const ancestors = [...(category?.ancestors ?? [])].reverse().map((ancestor) => ancestor.name);
	return [...ancestors, category?.name].filter((name) => name && name !== 'Root').join(':');
}

export async function getMyEbayItem(
	locals: App.Locals, itemId: string, detail: ListingDetail = 'summary'
): Promise<SellerListingResult> {
	if (!locals.ebayAccessToken) return { ok: false, status: 401, message: 'eBay authorization is required' };
	if ((env.EBAY_API_ENDPOINT ?? '').includes('sandbox') && !env.EBAY_GRAPHQL_ENDPOINT) {
		return { ok: false, status: 500, message: 'Configure EBAY_GRAPHQL_ENDPOINT for eBay Sandbox' };
	}
	const fail = (status: number, message: string): SellerListingResult => {
		console.error(`eBay sellerListings failed for itemId:${itemId}: ${message}`);
		return { ok: false, status, message };
	};
	const request = async (fields: string, tolerateErrors: boolean): Promise<SellerListingResult> => {
		const response = await fetch(env.EBAY_GRAPHQL_ENDPOINT || 'https://graphqlapi.ebay.com/graphql', {
			method: 'POST',
			headers: { Authorization: `Bearer ${locals.ebayAccessToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ query: queryFor(fields), variables: { input: { listings: [{ listingId: itemId }] } } })
		});
		const text = await response.text();
		if (!response.ok) {
			return fail(response.status, `sellerListings returned HTTP ${response.status}${text ? `: ${text.slice(0, 1000)}` : ''}`);
		}
		const body: {
			data?: { sellerListings?: {
				__typename?: string;
				listings?: { __typename?: string; listing?: SellerListing | null }[] | null;
			} | null };
			errors?: { message?: string }[];
		} = JSON.parse(text);
		const entry = body.data?.sellerListings?.listings?.[0];
		const listing = entry?.listing;
		const errors = [...new Set((body.errors ?? []).map((error) => error.message ?? 'Unknown GraphQL error'))].join('; ');
		// A copy of a listing must be complete, but a summary can do without whatever eBay could not resolve.
		if (errors && (!tolerateErrors || !listing)) return fail(502, `sellerListings returned errors: ${errors}`);
		if (!listing || listing.listingId !== itemId) {
			return fail(404, `sellerListings did not return listing ${itemId} (${entry?.__typename ?? body.data?.sellerListings?.__typename ?? 'no result'})`);
		}
		if (errors) console.warn(`eBay sellerListings partial errors for itemId:${itemId}: ${errors}`);
		return { ok: true, listing };
	};
	try {
		// A copy of a listing must be complete, but a summary can do without whatever eBay could not resolve.
		const fields = detail === 'full' ? FULL_FIELDS : detail === 'prelisting' ? PRELISTING_FIELDS : SUMMARY_FIELDS;
		const result = await request(fields, detail === 'summary');
		if (!result.ok || result.listing.listingTerms?.listingFormat !== 'AUCTION') return result;

		// eBay returns an error when auction data is requested for other formats, so it is fetched separately.
		const bids = await request(AUCTION_FIELDS, true);
		if (!bids.ok) return bids;
		const [item, ...others] = result.listing.items ?? [];
		const auctionDataSummary = bids.listing.items?.[0]?.auctionDataSummary;
		return { ok: true, listing: { ...result.listing, items: [{ ...item, auctionDataSummary }, ...others] } };
	} catch (error) {
		return fail(500, `sellerListings request failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}
