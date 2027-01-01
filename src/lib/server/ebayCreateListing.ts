/**
 * Converts a Listing API `sellerListings` listing (fetched with `full` detail) into `createListing` input.
 *
 * Only single-quantity, fixed price eBay US listings are supported. Anything that cannot be copied
 * faithfully is rejected, because the caller must know that before it ends the original listing.
 */
import { listingImageUrls, type ReturnDetails, type SellerListing, type ShippingLocation } from './ebaySellerListing';

export type CreateListingBuildResult =
	| { ok: true; input: Record<string, unknown> }
	| { ok: false; message: string };

class UnsupportedListing extends Error {}

function fail(reason: string): never {
	throw new UnsupportedListing(reason);
}

function text(value: unknown): string | undefined {
	return value === undefined || value === null || value === '' ? undefined : String(value);
}

function amount(value: unknown): number | undefined {
	const raw = text(value);
	return raw === undefined || !Number.isFinite(Number(raw)) ? undefined : Number(raw);
}

function positive(value: unknown): number | undefined {
	const parsed = amount(value);
	return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function money(value: { original?: { value?: unknown } | null } | null | undefined): number | undefined {
	return amount(value?.original?.value);
}

// Drops unset fields so eBay applies its own defaults; returns undefined for an empty object.
function compact(fields: Record<string, unknown>): Record<string, unknown> | undefined {
	const entries = Object.entries(fields).filter(([, value]) =>
		value !== undefined && value !== null && !(Array.isArray(value) && !value.length));
	return entries.length ? Object.fromEntries(entries) : undefined;
}

type Terms = NonNullable<SellerListing['listingTerms']>;
type Fulfillment = NonNullable<Terms['listingFulfillmentTerms']>;

function locations(values: ShippingLocation[] | null | undefined) {
	return (values ?? []).flatMap((location) => compact(location) ?? []);
}

function duration(value: unknown): string | undefined {
	return value === 'NOT_SPECIFIED' ? undefined : text(value);
}

function packageSpecifications(details: Fulfillment['packageSpecifications']) {
	if (!details) return undefined;
	const { length, width, height } = details.packageDimensions ?? {};
	const majorUnit = amount(details.packageWeight?.majorUnit);
	const minorUnit = amount(details.packageWeight?.minorUnit);

	const specifications = compact({
		irregularPackage: details.irregularPackage || undefined,
		packageDimensions: positive(length) && positive(width) && positive(height) ? { length, width, height } : undefined,
		packageType: text(details.listingPackageType),
		packageWeight: majorUnit || minorUnit ? compact({ majorUnit, minorUnit }) : undefined
	});
	return specifications && { measurementSystem: details.listingUnitOfMeasure ?? 'ENGLISH', ...specifications };
}

function shippingTerms(fulfillment: Fulfillment | null | undefined) {
	const terms = fulfillment?.shippingTerms;
	if (!terms) return fail('the listing has no shipping details');

	const policyId = text(terms.shippingBusinessPolicy?.businessPolicy?.businessPolicyId);
	if (policyId) {
		const overrideShippingOptions = (terms.shippingBusinessPolicy?.overrideShippingOptions ?? []).map((option) => compact({
			rank: option.rank,
			internationalShippingOption: option.internationalShippingOption,
			shippingCost: money(option.shippingCostAmount),
			additionalUnitShippingCost: money(option.additionalUnitShippingCostAmount)
		}));
		return { businessPolicy: compact({ businessPolicyId: policyId, overrideShippingOptions }) };
	}

	const domesticType = text(terms.marketplaceShippingOptions?.shippingCostType);
	const internationalType = text(terms.nonMarketplaceShippingOptions?.shippingCostType) ?? domesticType;
	if (!domesticType) fail('the listing has no shipping cost type');
	if (domesticType === 'FREIGHT' || internationalType === 'FREIGHT') fail('freight shipping is not supported');

	const services = (terms.shippingServices ?? []).map((service, index) => ({
		source: service,
		rank: service.rank ?? index + 1,
		international: Boolean(service.includedShipToLocations?.length)
	}));
	const shippingServices = services.map(({ source, rank, international }) => {
		const code = text(source.shippingService?.shippingServiceCode) ?? fail('a shipping service has no service code');
		const flat = (international ? internationalType : domesticType) === 'FLAT';
		let shippingCost = flat ? money(source.shippingCostAmount) : undefined;
		if (flat && shippingCost === undefined) {
			if (!fulfillment?.freeShippingAvailable || international) fail(`shipping service "${code}" has no flat shipping cost`);
			shippingCost = 0;
		}
		return compact({
			shippingServiceCode: code,
			// International services rank after the domestic ones.
			rank: international && rank <= 4 ? rank + 4 : rank,
			shippingCost,
			additionalUnitShippingCost: flat ? money(source.additionalUnitShippingCostAmount) : undefined,
			includedShipToLocations: international ? locations(source.includedShipToLocations) : undefined
		});
	});

	const options = (international: boolean) => {
		const source = international ? terms.nonMarketplaceShippingOptions : terms.marketplaceShippingOptions;
		const preference = source?.shippingPreference;
		return compact({
			costType: international ? internationalType : domesticType,
			packageHandlingCost: services
				.filter((service) => service.international === international)
				.map((service) => positive(money(service.source.listingPackageHandlingCost)))
				.find((cost) => cost !== undefined),
			promotionalShipping: preference?.promotionalShipping || undefined,
			shippingRateTableId: text(preference?.shippingRateTableId),
			combinedShippingRuleId: text(preference?.combinedShippingRuleId)
		});
	};

	return compact({
		buyerResponsibleForShipping: terms.buyerResponsibleForShipping || undefined,
		handlingTimeDuration: duration(terms.handlingTimeDuration),
		shippingServices,
		marketplaceShippingOptions: options(false),
		nonMarketplaceShippingOptions: services.some((service) => service.international) ? options(true) : undefined,
		includedShipToLocations: locations(terms.includedShipToLocations),
		excludedShipToLocations: locations(terms.excludedShipToLocations)
	});
}

function returnOptions(policy: ReturnDetails) {
	if (policy?.returnAccepted == null) return undefined;
	if (!policy.returnAccepted) return { returnAccepted: false };
	return compact({
		returnAccepted: true,
		refundMethod: text(policy.listingRefundMethod),
		returnDuration: duration(policy.returnDuration),
		returnShipmentInvoicee: text(policy.returnShipmentInvoicee)?.toUpperCase()
	});
}

function returnTerms(terms: Terms['listingReturnTerms']) {
	const policyId = text(terms?.businessPolicy?.businessPolicyId);
	if (policyId) return { businessPolicyId: policyId };
	return compact({
		domesticReturnTerms: returnOptions(terms?.domesticReturnTerms),
		internationalReturnTerms: returnOptions(terms?.internationalReturnTerms),
		returnInstructions: text(terms?.returnInstructions)
	});
}

function assertSupported(listing: SellerListing) {
	const format = listing.listingTerms?.listingFormat;
	if (format !== 'FIXED_PRICE') fail(`only fixed price listings are supported, not "${format}"`);
	if (listing.marketplace !== 'EBAY_US') fail(`only eBay US listings are supported, not "${listing.marketplace}"`);
	if (listing.__typename === 'VariationListing' || listing.items?.length !== 1) {
		fail('listings with variations are not supported');
	}
	const available = listing.items![0].itemTerms?.availability?.quantityAvailable;
	if (available !== 1) fail(`only listings with 1 available item are supported (found ${available ?? 'unknown'})`);

	const product = listing.sellerProduct;
	const terms = listing.listingTerms;
	const marketing = listing.items![0].itemTerms?.pricingTerms?.marketingPrice;
	const uncopied = ([
		['vehicle compatibility', product?.includesCompatibilities],
		['a vehicle VIN or VRM', product?.motorVehicleIdentifier?.vin || product?.motorVehicleIdentifier?.vrm],
		['trading card condition descriptors', product?.itemCondition?.conditionDescriptors?.length],
		['regulatory information',
			Object.entries(terms?.regulatory ?? {}).some(([key, value]) =>
				key !== '__typename' && value != null && !(Array.isArray(value) && !value.length))],
		['strikethrough or minimum advertised pricing',
			positive(money(marketing?.originalRetailPrice)) ?? positive(money(marketing?.minimumAdvertisedPrice))],
		['a lot size', positive(terms?.lotSize)]
	] as [string, unknown][]).find(([, value]) => value);
	if (uncopied) fail(`the listing has ${uncopied[0]}, which cannot be copied yet`);
}

function mapListing(listing: SellerListing, price: number, idempotencyKey: string) {
	assertSupported(listing);

	const product = listing.sellerProduct;
	const terms: Terms = listing.listingTerms ?? {};
	const item = listing.items![0];

	const title = text(product?.title) ?? fail('the listing has no title');
	const description = text(product?.description) ?? fail('the listing has no description');
	// HTML descriptions already control their own layout; plain-text line breaks need HTML equivalents.
	const listingDescription = /<\/?[a-z][\w:-]*(?:\s|\/?>)/i.test(description)
		? description
		: description.replace(/\r\n|\r|\n/g, '<br>');
	const categories = product?.categories;
	const primaryCategoryId = text(categories?.primaryCategory?.categoryId) ?? fail('the listing has no category');
	const imageUrls = listingImageUrls(listing).map((url) =>
		url.replace(/^http:\/\/i\.ebayimg\.com\//, 'https://i.ebayimg.com/'));
	if (!imageUrls.length || !imageUrls.every((url) => url.startsWith('https://'))) fail('the listing needs https picture URLs');
	const country = text(terms.itemLocation?.country);
	const postalCode = text(terms.itemLocation?.postalCode);
	const location = text(terms.itemLocation?.location);
	if (!country || !(postalCode || location)) fail('the listing has no item location');

	// eBay uses 0 (and 1 for "Other") when no store category was chosen.
	const storeCategory = (value: unknown) => ['0', '1'].includes(String(value)) ? undefined : text(value);
	const identifiers = item.itemSellerProduct?.productIdentifiers;
	const globalIdentifiers = compact({
		upc: text(identifiers?.globalIdentifiers?.upc),
		ean: text(identifiers?.globalIdentifiers?.ean),
		isbn: text(identifiers?.globalIdentifiers?.isbn)
	});
	const ebayProductId = text(identifiers?.ebayProduct?.epid);
	const condition = compact({
		conditionId: text(product?.itemCondition?.itemConditionId),
		conditionDescription: text(product?.itemCondition?.conditionDescription)
	});

	// Offer thresholds move with the price so a discount cannot make them invalid.
	const priceRatio = price / money(item.itemTerms?.pricingTerms?.fixedPrice)!;
	const threshold = (value: number | undefined) => {
		const original = positive(value);
		return original === undefined ? undefined : Math.round(original * priceRatio * 100) / 100;
	};
	const bestOfferTerms = terms.bestOfferTerms?.acceptBestOffer
		? compact({
			bestOfferEnabled: true,
			autoAcceptThreshold: threshold(money(terms.bestOfferTerms.autoAcceptThresholdAmount)),
			autoDeclineThreshold: threshold(money(terms.bestOfferTerms.autoDeclineThresholdAmount))
		})
		: undefined;

	const fulfillment = terms.listingFulfillmentTerms;
	const tax = terms.taxTerms;
	const salesTaxPercentage = positive(tax?.salesTaxPercentage);
	const charityId = text(terms.charity?.charityOrganization?.charityOrganizationId);
	const paymentPolicyId = text(terms.listingPaymentTerms?.businessPolicy?.businessPolicyId);
	const sku = text(item.sku);

	return compact({
		idempotencyKey,
		marketplace: 'EBAY_US',
		sku,
		// createListing tracks by SKU by default, which would require the SKU to be unique.
		inventoryTrackingBySku: Boolean(listing.inventoryTrackingBySku),
		product: compact({
			title,
			description: listingDescription,
			categories: compact({
				primaryCategoryId,
				secondaryCategoryId: text(categories?.secondaryCategory?.categoryId),
				storePrimaryCategoryId: storeCategory(categories?.storePrimaryCategory?.id),
				storeSecondaryCategoryId: storeCategory(categories?.storeSecondaryCategory?.id)
			}),
			aspects: (product?.aspects ?? []).map((aspect) => ({ name: String(aspect.name), values: aspect.values ?? [] })),
			imageUrls,
			itemCondition: condition,
			videoIds: (product?.videos ?? []).flatMap((video) => video.videoId || [])
		}),
		listingItems: {
			items: [compact({
				sku,
				itemTerms: {
					availability: { quantityAvailable: 1 },
					pricingTerms: { fixedPrice: price }
				},
				product: globalIdentifiers || ebayProductId
					? { productIdentifiers: compact({
						ebayProductId,
						globalIdentifiers,
						// Keep the seller's own title, description and pictures.
						includeEbayProductDetails: false
					}) }
					: undefined
			})]
		},
		listingTerms: compact({
			listingFormat: 'FIXED_PRICE',
			lifecycleTerms: { listingDurationInDays: 'GTC' },
			itemLocation: compact({ country, postalCode, location }),
			bestOfferTerms,
			fulfillmentTerms: compact({
				digitalDeliverySupported: fulfillment?.digitalDeliverySupported || undefined,
				globalShippingSupported: fulfillment?.globalShippingSupported || undefined,
				packageSpecifications: packageSpecifications(fulfillment?.packageSpecifications),
				shippingTerms: shippingTerms(fulfillment)
			}),
			returnTerms: returnTerms(terms.listingReturnTerms),
			paymentTerms: paymentPolicyId ? { businessPolicyId: paymentPolicyId } : undefined,
			hideParticipation: terms.hideParticipation || undefined,
			internationalSiteVisibility: terms.internationalSiteVisibility,
			buyerRestrictions: compact({
				quantityLimitPerBuyer: positive(terms.buyerRestrictions?.quantityLimitPerBuyer),
				disableBuyerRestrictions: terms.buyerRestrictions?.disableBuyerRestrictions || undefined
			}),
			charity: charityId
				? { charityOrganizationId: charityId, donationPercentage: amount(terms.charity?.donationPercentage) }
				: undefined,
			taxTerms: compact({
				salesTaxTableUsed: tax?.salesTaxTableUsed || undefined,
				salesTaxPercentage,
				salesTaxJurisdictionId: salesTaxPercentage ? text(tax?.salesTaxJurisdictionId) : undefined,
				salesTaxApplicableToShipping: salesTaxPercentage ? Boolean(tax?.salesTaxApplicableToShipping) : undefined,
				vatPercentage: positive(tax?.vatPercentage)
			}),
			visualEnhancements: compact({
				subtitle: text(terms.visualEnhancements?.subtitle),
				galleryPlus: terms.visualEnhancements?.galleryPlus || undefined,
				boldTitle: terms.visualEnhancements?.boldTitle || undefined
			})
		})
	}) as Record<string, unknown>;
}

export function buildCreateListingInput(
	listing: SellerListing, price: number, idempotencyKey: string
): CreateListingBuildResult {
	try {
		return { ok: true, input: mapListing(listing, price, idempotencyKey) };
	} catch (error) {
		if (error instanceof UnsupportedListing) return { ok: false, message: error.message };
		throw error;
	}
}
