/**
 * Converts a Trading `GetItem` item into Listing API `createListing` input.
 *
 * Only single-quantity, fixed price eBay US listings are supported. Anything that cannot be copied
 * faithfully is rejected, because the caller must know that before it ends the original listing.
 * The item must be parsed with string values, otherwise leading zeros (postal codes, SKUs) are lost.
 */

export type CreateListingBuildResult =
	| { ok: true; input: Record<string, unknown> }
	| { ok: false; message: string };

class UnsupportedListing extends Error {}

function fail(reason: string): never {
	throw new UnsupportedListing(reason);
}

function toArray(value: any): any[] {
	if (value === undefined || value === null || value === '') return [];
	return Array.isArray(value) ? value : [value];
}

function isTrue(value: unknown): boolean {
	return String(value) === 'true';
}

function text(value: unknown): string | undefined {
	return value === undefined || value === null || value === '' ? undefined : String(value);
}

function amount(value: unknown): number | undefined {
	const parsed = Number(text(value));
	return Number.isFinite(parsed) ? parsed : undefined;
}

function positive(value: unknown): number | undefined {
	const parsed = amount(value);
	return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

// Drops unset fields so eBay applies its own defaults; returns undefined for an empty object.
function compact(fields: Record<string, unknown>): Record<string, unknown> | undefined {
	const entries = Object.entries(fields).filter(([, value]) => value !== undefined && !(Array.isArray(value) && !value.length));
	return entries.length ? Object.fromEntries(entries) : undefined;
}

function duration(days: unknown, field: string): string | undefined {
	const value = text(days)?.replace(/^Days_/, '');
	if (value === undefined) return undefined;
	if (!['0', '1', '2', '3', '4', '5', '6', '7', '10', '14', '15', '20', '25', '30', '40', '60'].includes(value)) {
		fail(`${field} "${days}" is not supported`);
	}
	return `DAYS_${value}`;
}

const PACKAGE_TYPES: Record<string, string> = {
	None: 'NONE',
	Letter: 'LETTER',
	LargeEnvelope: 'LARGE_ENVELOPE',
	PackageThickEnvelope: 'PACKAGE_THICK_ENVELOPE',
	ParcelOrPaddedEnvelope: 'PARCEL_OR_PADDED_ENVELOPE',
	USPSLargePack: 'USPS_LARGE_PACK',
	USPSFlatRateEnvelope: 'USPS_FLAT_RATE_ENVELOPE',
	UPSLetter: 'UPS_LETTER',
	VeryLargePack: 'VERY_LARGE_PACK',
	ExtraLargePack: 'EXTRA_LARGE_PACK',
	PaddedBags: 'PADDED_BAGS',
	ToughBags: 'TOUGH_BAGS',
	ExpandableToughBags: 'EXPANDABLE_TOUGH_BAGS',
	MailingBoxes: 'MAILING_BOXES',
	Roll: 'ROLL',
	Winepak: 'WINE_PAK',
	BulkyGoods: 'BULKY_GOODS',
	Furniture: 'FURNITURE'
};

const CONTINENTS: Record<string, string> = {
	Africa: 'AFRICA',
	Asia: 'ASIA',
	Europe: 'EUROPE',
	'North America': 'NORTH_AMERICA',
	'South America': 'SOUTH_AMERICA'
};

const SHIPPING_REGIONS: Record<string, string> = {
	Worldwide: 'WORLDWIDE',
	Americas: 'AMERICAS',
	EuropeanUnion: 'EUROPEAN_UNION',
	'Middle East': 'MIDDLE_EAST',
	'Southeast Asia': 'SOUTHEAST_ASIA',
	Oceania: 'OCEANIA',
	'Central America and Caribbean': 'CENTRAL_AMERICA_AND_CARIBBEAN',
	'PO Box': 'PO_BOX',
	'APO/FPO': 'APO_FPO',
	'Alaska/Hawaii': 'ALASKA_HAWAII',
	'US Protectorates': 'US_PROTECTORATES',
	None: 'NONE'
};

function shippingLocation(value: unknown) {
	const name = String(value);
	if (CONTINENTS[name]) return { continent: CONTINENTS[name] };
	if (SHIPPING_REGIONS[name]) return { sellerShippingRegion: SHIPPING_REGIONS[name] };
	if (/^[A-Z]{2}$/.test(name)) return { country: name };
	return fail(`shipping location "${name}" is not supported`);
}

function packageSpecifications(details: any) {
	if (!details) return undefined;
	const [length, width, height] = [details.PackageLength, details.PackageWidth, details.PackageDepth].map(positive);
	const majorUnit = amount(details.WeightMajor);
	const minorUnit = amount(details.WeightMinor);
	const packageType = text(details.ShippingPackage);
	if (packageType && !PACKAGE_TYPES[packageType]) fail(`package type "${packageType}" is not supported`);

	const specifications = compact({
		irregularPackage: isTrue(details.ShippingIrregular) || undefined,
		packageDimensions: length && width && height ? { length, width, height } : undefined,
		packageType: packageType ? PACKAGE_TYPES[packageType] : undefined,
		packageWeight: majorUnit || minorUnit ? compact({ majorUnit, minorUnit }) : undefined
	});
	return specifications && { measurementSystem: 'ENGLISH', ...specifications };
}

const COST_TYPES: Record<string, [string, string]> = {
	Flat: ['FLAT', 'FLAT'],
	Calculated: ['CALCULATED', 'CALCULATED'],
	FlatDomesticCalculatedInternational: ['FLAT', 'CALCULATED'],
	CalculatedDomesticFlatInternational: ['CALCULATED', 'FLAT'],
	NotSpecified: ['NOT_SPECIFIED', 'NOT_SPECIFIED']
};

function shippingTerms(item: any) {
	const policyId = text(item.SellerProfiles?.SellerShippingProfile?.ShippingProfileID);
	if (policyId) return { businessPolicy: { businessPolicyId: policyId } };

	const details = item.ShippingDetails;
	if (!details) return fail('the listing has no shipping details');
	const shippingType = text(details.ShippingType) ?? '';
	const costTypes = COST_TYPES[shippingType];
	if (!costTypes) fail(`shipping type "${shippingType}" is not supported`);

	const services = (options: any, international: boolean) => toArray(options).map((service, index) => compact({
		shippingServiceCode: text(service.ShippingService),
		rank: (amount(service.ShippingServicePriority) ?? index + 1) + (international ? 4 : 0),
		shippingCost: costTypes[international ? 1 : 0] === 'FLAT'
			? (isTrue(service.FreeShipping) ? 0 : amount(service.ShippingServiceCost))
			: undefined,
		additionalUnitShippingCost: costTypes[international ? 1 : 0] === 'FLAT' ? amount(service.ShippingServiceAdditionalCost) : undefined,
		includedShipToLocations: international ? toArray(service.ShipToLocation).map(shippingLocation) : undefined
	}));
	const options = (international: boolean) => compact({
		costType: costTypes[international ? 1 : 0],
		packageHandlingCost: positive(international
			? details.CalculatedShippingRate?.InternationalPackagingHandlingCosts
			: details.CalculatedShippingRate?.PackagingHandlingCosts),
		promotionalShipping: isTrue(international ? details.InternationalPromotionalShippingDiscount : details.PromotionalShippingDiscount) || undefined,
		shippingRateTableId: text(international ? details.RateTableDetails?.InternationalRateTableId : details.RateTableDetails?.DomesticRateTableId),
		combinedShippingRuleId: text(international ? details.InternationalShippingDiscountProfileID : details.ShippingDiscountProfileID)
	});
	const international = services(details.InternationalShippingServiceOption, true);

	return compact({
		handlingTimeDuration: duration(item.DispatchTimeMax, 'handling time'),
		shippingServices: [...services(details.ShippingServiceOptions, false), ...international],
		marketplaceShippingOptions: options(false),
		nonMarketplaceShippingOptions: international.length ? options(true) : undefined,
		includedShipToLocations: toArray(item.ShipToLocations).map(shippingLocation),
		excludedShipToLocations: toArray(details.ExcludeShipToLocation).map(shippingLocation)
	});
}

function returnOptions(policy: any, prefix: '' | 'International') {
	const accepted = text(policy?.[`${prefix}ReturnsAcceptedOption`]);
	if (!accepted) return undefined;
	if (accepted !== 'ReturnsAccepted') return { returnAccepted: false };
	const paidBy = text(policy[`${prefix}ShippingCostPaidByOption`]);
	return compact({
		returnAccepted: true,
		refundMethod: 'MONEY_BACK',
		returnDuration: duration(policy[`${prefix}ReturnsWithinOption`], 'return period'),
		returnShipmentInvoicee: paidBy?.toUpperCase()
	});
}

function returnTerms(item: any) {
	const policyId = text(item.SellerProfiles?.SellerReturnProfile?.ReturnProfileID);
	if (policyId) return { businessPolicyId: policyId };
	return compact({
		domesticReturnTerms: returnOptions(item.ReturnPolicy, ''),
		internationalReturnTerms: returnOptions(item.ReturnPolicy, 'International')
	});
}

function assertSupported(item: any) {
	if (item.ListingType !== 'FixedPriceItem') fail(`only fixed price listings are supported, not "${item.ListingType}"`);
	if (item.Site !== 'US') fail(`only eBay US listings are supported, not "${item.Site}"`);
	const available = Number(item.Quantity) - Number(item.SellingStatus?.QuantitySold ?? 0);
	if (available !== 1) fail(`only listings with 1 available item are supported (found ${available})`);
	if (item.Variations) fail('listings with variations are not supported');

	const uncopied = [
		['vehicle compatibility', item.ItemCompatibilityList],
		['a vehicle VIN or VRM', item.VIN ?? item.VRM],
		['trading card condition descriptors', item.ConditionDescriptors],
		['regulatory information', item.Regulatory],
		['strikethrough or minimum advertised pricing',
			positive(item.DiscountPriceInfo?.OriginalRetailPrice) ?? positive(item.DiscountPriceInfo?.MinimumAdvertisedPrice)],
		['a lot size', positive(item.LotSize)]
	].find(([, value]) => value !== undefined && value !== '');
	if (uncopied) fail(`the listing has ${uncopied[0]}, which cannot be copied yet`);
}

function mapListing(item: any, price: number, idempotencyKey: string) {
	assertSupported(item);

	const title = text(item.Title) ?? fail('the listing has no title');
	const description = text(item.Description) ?? fail('the listing has no description');
	// HTML descriptions already control their own layout; plain-text line breaks need HTML equivalents.
	const listingDescription = /<\/?[a-z][\w:-]*(?:\s|\/?>)/i.test(description)
		? description
		: description.replace(/\r\n|\r|\n/g, '<br>');
	const primaryCategoryId = text(item.PrimaryCategory?.CategoryID) ?? fail('the listing has no category');
	const imageUrls = toArray(item.PictureDetails?.PictureURL).map((url) =>
		String(url).replace(/^http:\/\/i\.ebayimg\.com\//, 'https://i.ebayimg.com/'));
	if (!imageUrls.length || !imageUrls.every((url) => url.startsWith('https://'))) fail('the listing needs https picture URLs');
	const country = text(item.Country);
	const postalCode = text(item.PostalCode);
	const location = text(item.Location);
	if (!country || !(postalCode || location)) fail('the listing has no item location');

	// eBay uses 0 (and 1 for "Other") when no store category was chosen.
	const storeCategory = (value: unknown) => ['0', '1'].includes(String(value)) ? undefined : text(value);
	const identifiers = item.ProductListingDetails;
	const globalIdentifiers = compact({
		upc: text(identifiers?.UPC),
		ean: text(identifiers?.EAN),
		isbn: text(identifiers?.ISBN)
	});
	const ebayProductId = text(identifiers?.ProductReferenceID);
	const condition = compact({
		conditionId: text(item.ConditionID),
		conditionDescription: text(item.ConditionDescription)
	});

	// Offer thresholds move with the price so a discount cannot make them invalid.
	const priceRatio = price / Number(item.SellingStatus.CurrentPrice);
	const threshold = (value: unknown) => {
		const original = positive(value);
		return original === undefined ? undefined : Math.round(original * priceRatio * 100) / 100;
	};
	const bestOfferTerms = isTrue(item.BestOfferDetails?.BestOfferEnabled)
		? compact({
			bestOfferEnabled: true,
			autoAcceptThreshold: threshold(item.ListingDetails?.BestOfferAutoAcceptPrice),
			autoDeclineThreshold: threshold(item.ListingDetails?.MinimumBestOfferPrice)
		})
		: undefined;

	const salesTax = item.ShippingDetails?.SalesTax;
	const salesTaxPercentage = positive(salesTax?.SalesTaxPercent);
	const charityId = text(item.Charity?.CharityID);
	const paymentPolicyId = text(item.SellerProfiles?.SellerPaymentProfile?.PaymentProfileID);
	const visibility = toArray(item.CrossBorderTrade).map((region) =>
		region === 'UK' ? 'UNITED_KINGDOM' : region === 'North America' ? 'NORTH_AMERICA' : undefined
	).filter(Boolean);

	return compact({
		idempotencyKey,
		marketplace: 'EBAY_US',
		sku: text(item.SKU),
		// createListing tracks by SKU by default, which would require the SKU to be unique.
		inventoryTrackingBySku: item.InventoryTrackingMethod === 'SKU',
		product: compact({
			title,
			description: listingDescription,
			categories: compact({
				primaryCategoryId,
				secondaryCategoryId: text(item.SecondaryCategory?.CategoryID),
				storePrimaryCategoryId: storeCategory(item.Storefront?.StoreCategoryID),
				storeSecondaryCategoryId: storeCategory(item.Storefront?.StoreCategory2ID)
			}),
			aspects: toArray(item.ItemSpecifics?.NameValueList).map((specific) => ({
				name: String(specific.Name),
				values: toArray(specific.Value).map(String)
			})),
			imageUrls,
			itemCondition: condition,
			videoIds: toArray(item.VideoDetails?.VideoID).map(String)
		}),
		listingItems: {
			items: [compact({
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
				packageSpecifications: packageSpecifications(item.ShippingPackageDetails),
				shippingTerms: shippingTerms(item)
			}),
			returnTerms: returnTerms(item),
			paymentTerms: paymentPolicyId ? { businessPolicyId: paymentPolicyId } : undefined,
			hideParticipation: isTrue(item.PrivateListing) || undefined,
			internationalSiteVisibility: visibility,
			buyerRestrictions: compact({
				quantityLimitPerBuyer: positive(item.QuantityRestrictionPerBuyer?.MaximumQuantity),
				disableBuyerRestrictions: isTrue(item.DisableBuyerRequirements) || undefined
			}),
			charity: charityId ? { charityOrganizationId: charityId, donationPercentage: amount(item.Charity.DonationPercent) } : undefined,
			taxTerms: compact({
				salesTaxTableUsed: isTrue(item.UseTaxTable) || undefined,
				salesTaxPercentage,
				salesTaxJurisdictionId: salesTaxPercentage ? text(salesTax.SalesTaxState) : undefined,
				salesTaxApplicableToShipping: salesTaxPercentage ? isTrue(salesTax.ShippingIncludedInTax) : undefined,
				vatPercentage: positive(item.VATDetails?.VATPercent)
			}),
			visualEnhancements: compact({
				subtitle: text(item.SubTitle),
				galleryPlus: item.PictureDetails?.GalleryType === 'Plus' || undefined,
				boldTitle: toArray(item.ListingEnhancement).includes('BoldTitle') || undefined
			})
		})
	}) as Record<string, unknown>;
}

export function buildCreateListingInput(item: any, price: number, idempotencyKey: string): CreateListingBuildResult {
	try {
		return { ok: true, input: mapListing(item, price, idempotencyKey) };
	} catch (error) {
		if (error instanceof UnsupportedListing) return { ok: false, message: error.message };
		throw error;
	}
}
