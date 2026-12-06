import { json } from "@sveltejs/kit";
import { env } from '$env/dynamic/private';
import { type MetaDataModel, getEbayMetadata, StatusCodes, replaceEbayItemId, updateActiveEbayItem, updateEbayMetadata, updateEbayToken, type TransactionRecord, type TransactionLedger } from "./DatabaseUtils";
import { XMLParser } from "fast-xml-parser";
import { da } from "date-fns/locale";
import { MAX_DISCOUNT_PERCENT, nextDiscountPrice, validateRelistDiscount } from "$lib/relistDiscount";

interface Success<T> {
    status: 'success';
    data: T;
}

interface Failure {
    status: 'error';
    message: string;
}

interface EbayTokens {
    access_token: string;
    refresh_token: string;
    expires_in: number;
}

// Combine them into a discriminated union
type Result<T> = Success<T> | Failure;


export function escapeXml(value: any): string {
    if (value === null || value === undefined) {
        return '';
    }

    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function xmlNode(name: string, value: any): string {
    if (
        value === undefined ||
        value === null ||
        value === ''
    ) {
        return '';
    }

    return `<${name}>${escapeXml(value)}</${name}>`;
}

function xmlAmountNode(
    name: string,
    value: any,
    currency = 'USD'
): string {
    if (
        value === undefined ||
        value === null
    ) {
        return '';
    }

    return `<${name} currencyID="${currency}">${value}</${name}>`;
}

// Helper to safely get ItemID whether Transaction is an object or array
function getItemIdFromTransaction(transaction: any): string | null {
    if (!transaction) return null;
    const txns = Array.isArray(transaction) ? transaction : [transaction];
    for (const tx of txns) {
        if (tx?.Item?.ItemID) return String(tx.Item.ItemID);
    }
    return null;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function toNumber(value: unknown): number {
    const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
    return Number.isFinite(n) ? n : 0;
}

// The sale date for tax purposes is when the order was paid, not when the listing ended.
function getOrderSoldTime(order: any, txn: any): Date | undefined {
    const raw = order?.PaidTime ?? order?.CreatedTime ?? txn?.CreatedDate;
    if (!raw) return undefined;
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

function getBuyerShippingCost(order: any): number {
    if (order?.IsMultiLegShipping) {
        return toNumber(order.MultiLegShippingDetails?.SellerShipmentToLogisticsProvider?.ShippingServiceDetails?.TotalShippingCost);
    }
    return toNumber(asArray<any>(order?.TransactionArray?.Transaction)[0]?.ActualShippingCost);
}

// Finance transaction amounts are already net of any fees included in that transaction.
export function buildTransactionLedger(financeTransactions: any[] | null, orderId?: string): TransactionLedger | undefined {
    if (!financeTransactions || financeTransactions.length === 0) {
        return undefined;
    }

    const transactions: TransactionRecord[] = [];
    let totalSaleAmount = 0;
    let totalRefunds = 0;
    let totalFees = 0;
    let totalShippingLabels = 0;
    let totalOtherAmount = 0;
    let netAmount = 0;

    for (const txn of financeTransactions) {
        const rawAmount = Number(txn.amount?.value);
        const bookingEntry = txn.bookingEntry;
        const currency = txn.amount?.currency;
        if (txn.amount?.value == null || !Number.isFinite(rawAmount) ||
            Math.abs(rawAmount * 100 - Math.round(rawAmount * 100)) > 1e-6 ||
            (bookingEntry !== 'CREDIT' && bookingEntry !== 'DEBIT') ||
            (currency != null && currency !== 'USD')) {
            console.error(`Cannot build eBay transaction ledger for order ${orderId ?? '(unknown)'}: invalid amount, currency, or booking entry.`);
            return undefined;
        }
        const amount = Math.round(Math.abs(rawAmount) * 100) * (bookingEntry === 'DEBIT' ? -1 : 1);
        const transactionType = txn.transactionType ?? '';
        const feeType = txn.feeType ?? '';
        const transactionDate = txn.transactionDate ? new Date(txn.transactionDate) : new Date();

        const record: TransactionRecord = {
            orderId: orderId || txn.orderId,
            ...(txn.transactionId && { transactionId: String(txn.transactionId) }),
            transactionType,
            transactionDate,
            amount: amount / 100,
            bookingEntry,
            description: getTransactionDescription(txn),
            ...(feeType && { feeType }),
            ...(currency && { currency }),
            ...(txn.totalFeeAmount?.value != null && { totalFeeAmount: toNumber(txn.totalFeeAmount.value) })
        };

        transactions.push(record);

        if (transactionType === 'SALE') {
            totalSaleAmount += amount;
        } else if (transactionType === 'REFUND') {
            totalRefunds += amount;
        } else if (transactionType === 'SHIPPING_LABEL') {
            totalShippingLabels += amount;
        } else if (transactionType === 'NON_SALE_CHARGE') {
            if (feeType === 'RETURN_LABEL_CHARGE') {
                totalShippingLabels += amount;
            } else {
                totalFees += amount;
            }
        } else if (transactionType === 'ADJUSTMENT') {
            totalFees += amount;
        } else {
            totalOtherAmount += amount;
        }
        netAmount += amount;
    }

    return {
        calculationVersion: 2,
        transactions,
        totalSaleAmount: totalSaleAmount / 100,
        totalRefunds: totalRefunds / 100,
        totalFees: totalFees / 100,
        totalShippingLabels: totalShippingLabels / 100,
        totalOtherAmount: totalOtherAmount / 100,
        netAmount: netAmount / 100
    };
}

// Get human-readable description for a transaction
export function getTransactionDescription(txn: any): string {
    const type = txn.transactionType ?? 'UNKNOWN';
    const feeType = txn.feeType ?? '';

    const descriptions: Record<string, string> = {
        'SALE': 'Order Sale',
        'REFUND': 'Refund',
        'SHIPPING_LABEL': 'Shipping Label',
        'ADJUSTMENT': 'Adjustment',
        'CREDIT': 'Credit',
        'NON_SALE_CHARGE': feeType ? `${feeType} Fee` : 'Charge'
    };

    return descriptions[type] || type;
}

// Fields are set only when known so a partial sync never overwrites stored values or user-entered purchase data.
function buildOrderMetadata(order: any, financeTransactions: any[] | null): MetaDataModel {
    const txn: any = asArray<any>(order?.TransactionArray?.Transaction)[0];
    const metadata: MetaDataModel = { soldPrice: toNumber(txn?.TransactionPrice) };

    if (txn?.Item?.Title) metadata.title = String(txn.Item.Title);

    const soldTime = getOrderSoldTime(order, txn);
    if (soldTime) metadata.soldTime = soldTime;

    if (!financeTransactions) {
        if (txn?.FinalValueFee != null) metadata.feePrice = toNumber(txn.FinalValueFee);
        return metadata;
    }

    // Build the transaction ledger
    const orderId = order.OrderID ? String(order.OrderID) : undefined;
    const ledger = asArray<any>(order?.TransactionArray?.Transaction).length === 1
        ? buildTransactionLedger(financeTransactions, orderId)
        : undefined;
    if (ledger) {
        metadata.transactionLedger = ledger;
    }

    // totalFeeAmount on the SALE transaction already includes payment processing fees.
    const sale = financeTransactions.find((t: any) => t.transactionType === 'SALE');
    if (sale?.totalFeeAmount) metadata.feePrice = toNumber(sale.totalFeeAmount.value);

    const labelCost = financeTransactions
        .filter((t: any) => t.transactionType === 'SHIPPING_LABEL' && t.bookingEntry !== 'CREDIT')
        .reduce((sum: number, t: any) => sum + Math.abs(toNumber(t.amount?.value)), 0);
    const adFee = financeTransactions
        .filter((t: any) => t.transactionType === 'NON_SALE_CHARGE' && t.feeType === 'AD_FEE')
        .reduce((sum: number, t: any) => sum + Math.abs(toNumber(t.amount?.value)), 0);

    metadata.shippingLabelCost = labelCost;
    metadata.addFeeGeneral = adFee;
    metadata.finalShippingCost = parseFloat((getBuyerShippingCost(order) - labelCost).toFixed(2));

    return metadata;
}

const ORDER_SYNC_WINDOW_DAYS = 89;
const ORDER_SYNC_MAX_AGE_DAYS = 729; // Stay inside the two-year limit despite request latency and leap years.
const ORDER_SYNC_PAGE_SIZE = 100;
const FINANCES_BATCH_SIZE = 10;

interface FulfillmentMoney extends Record<string, unknown> {
    value?: unknown;
}

interface FulfillmentOrderLineItem extends Record<string, unknown> {
    legacyItemId?: unknown;
    title?: unknown;
    lineItemCost?: FulfillmentMoney;
}

interface FulfillmentOrderPayment extends Record<string, unknown> {
    paymentStatus?: unknown;
    paymentDate?: unknown;
}

interface FulfillmentOrder extends Record<string, unknown> {
    orderId: string;
    creationDate?: unknown;
    orderPaymentStatus?: unknown;
    paymentSummary?: { payments?: FulfillmentOrderPayment[] };
    pricingSummary?: { deliveryCost?: FulfillmentMoney };
    lineItems: FulfillmentOrderLineItem[];
}

interface SoldOrderTransaction {
    TransactionID?: unknown;
    TransactionPrice?: unknown;
    ActualShippingCost?: unknown;
    CreatedDate?: unknown;
    ReturnStatus?: unknown;
    Item: { ItemID?: string; Title?: string };
}

interface SoldOrderView {
    OrderID: string;
    OrderStatus?: unknown;
    PaidTime?: unknown;
    CreatedTime?: unknown;
    ReturnStatus?: unknown;
    TransactionArray: { Transaction: SoldOrderTransaction[] };
    PictureURL?: unknown;
    StartTime?: unknown;
    EndTime?: unknown;
    shippingLabelCost?: number;
    addFeeGeneral?: number;
    finalValueFee?: unknown;
    Metadata?: MetaDataModel;
}

type OrdersPageResult =
    | { ok: true; orders: FulfillmentOrder[]; total: number; hasMore: boolean }
    | { ok: false; status: number; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isFulfillmentOrderLineItem(value: unknown): value is FulfillmentOrderLineItem {
    return isRecord(value) && (value.lineItemCost == null || isRecord(value.lineItemCost));
}

function isFulfillmentOrder(value: unknown): value is FulfillmentOrder {
    if (!isRecord(value) || typeof value.orderId !== 'string' || value.orderId.length === 0 || !Array.isArray(value.lineItems) ||
        !value.lineItems.every(isFulfillmentOrderLineItem)) {
        return false;
    }

    const paymentSummary = value.paymentSummary;
    if (paymentSummary != null) {
        if (!isRecord(paymentSummary) || (paymentSummary.payments != null &&
            (!Array.isArray(paymentSummary.payments) || !paymentSummary.payments.every(isRecord)))) {
            return false;
        }
    }

    const pricingSummary = value.pricingSummary;
    return pricingSummary == null || (isRecord(pricingSummary) &&
        (pricingSummary.deliveryCost == null || isRecord(pricingSummary.deliveryCost)));
}

function isFulfillmentOrdersPage(value: unknown): value is { orders?: FulfillmentOrder[]; total: number } {
    return isRecord(value) && (value.orders === undefined ||
        (Array.isArray(value.orders) && value.orders.every(isFulfillmentOrder))) &&
        typeof value.total === 'number' && Number.isInteger(value.total) && value.total >= 0;
}

async function fetchFulfillmentOrdersPage(
    locals: App.Locals,
    fromDate: Date,
    toDate: Date,
    limit: number,
    offset: number
): Promise<OrdersPageResult> {
    // An open upper bound avoids eBay rejecting a timestamp near its current time.
    const upperBound = toDate.getTime() >= Date.now() - 60_000 ? '' : toDate.toISOString();
    const params = new URLSearchParams({
        filter: `creationdate:[${fromDate.toISOString()}..${upperBound}]`,
        limit: String(limit),
        offset: String(offset)
    });
    try {
        console.log('Fulfillment getOrders request:', {
            from: fromDate.toISOString(),
            to: upperBound || '(open)',
            limit,
            offset
        });
        const response = await fetch(`${env.EBAY_API_ENDPOINT}sell/fulfillment/v1/order?${params.toString()}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${locals.ebayAccessToken}`,
                'Accept': 'application/json'
            }
        });
        if (!response.ok) {
            const body = await response.text();
            let errorIds: number[] = [];
            try {
                const details: unknown = JSON.parse(body);
                if (isRecord(details) && Array.isArray(details.errors)) {
                    errorIds = details.errors.flatMap((entry: unknown) =>
                        isRecord(entry) && typeof entry.errorId === 'number' ? [entry.errorId] : []
                    );
                }
            } catch {
                console.warn('Fulfillment getOrders returned a non-JSON error response.');
            }
            console.error('Fulfillment getOrders failed:', { status: response.status, errorIds });
            return { ok: false, status: response.status, message: `Fulfillment getOrders failed (HTTP ${response.status}${errorIds.length ? `, eBay error ${errorIds.join(', ')}` : ''})` };
        }

        let data: unknown;
        try {
            data = await response.json();
        } catch (error) {
            console.error('Fulfillment getOrders returned invalid JSON:', error);
            return { ok: false, status: 502, message: 'Invalid Fulfillment API response' };
        }

        if (!isFulfillmentOrdersPage(data)) {
            console.error('Fulfillment getOrders response is missing orders or total');
            return { ok: false, status: 502, message: 'Invalid Fulfillment API response' };
        }

        const { total } = data;
        const orders = data.orders ?? [];
        if (orders.length === 0 && offset < total) {
            console.error('Fulfillment getOrders returned an empty page before the reported total');
            return { ok: false, status: 502, message: 'Incomplete Fulfillment API response' };
        }
        console.log('Fulfillment getOrders response:', { status: response.status, count: orders.length, total });
        return {
            ok: true,
            orders,
            total,
            hasMore: offset + orders.length < total
        };
    } catch (error) {
        console.error('fetchFulfillmentOrdersPage error:', error);
        return { ok: false, status: 500, message: 'Failed to retrieve eBay orders' };
    }
}

// Preserve the app's sold-order view fields while using Fulfillment API responses.
function toSoldOrderView(order: FulfillmentOrder): SoldOrderView {
    const paidTime = order.paymentSummary?.payments?.find((payment) => payment.paymentStatus === 'PAID')?.paymentDate;

    return {
        OrderID: order.orderId,
        OrderStatus: order.orderPaymentStatus === 'PAID' ? 'Completed' : order.orderPaymentStatus,
        PaidTime: paidTime,
        CreatedTime: order.creationDate,
        TransactionArray: {
            Transaction: order.lineItems.map((line, index) => ({
                TransactionPrice: line.lineItemCost?.value,
                ActualShippingCost: index === 0 ? order.pricingSummary?.deliveryCost?.value : undefined,
                CreatedDate: paidTime ?? order.creationDate,
                Item: {
                    ...(typeof line.legacyItemId === 'string' || typeof line.legacyItemId === 'number'
                        ? { ItemID: String(line.legacyItemId) }
                        : {}),
                    ...(typeof line.title === 'string' && line.title.length > 0 ? { Title: line.title } : {})
                }
            }))
        }
    };
}

// Fulfillment orders can omit a listing title, so look it up when the order has no title.
async function fetchItemTitle(locals: App.Locals, itemId: string): Promise<string | undefined> {
    console.log(`fetchItemTitle called for itemId:${itemId}`);
    const result = await getMyEbayItem(locals, itemId, ['Title']);
    if (!('data' in result) || result.status !== 200) {
        console.warn(`GetItem title lookup failed for itemId:${itemId} status:${'status' in result ? result.status : 'n/a'}`);
        return undefined;
    }
    const title = result.data?.GetItemResponse?.Item?.Title;
    if (!title) console.warn(`GetItem returned no title for itemId:${itemId}`);
    return title ? String(title) : undefined;
}

const FULFILLMENT_PAGE_SIZE = 200;

// Fills blank titles for existing records using the Fulfillment API's longer order lookback.
export async function backfillItemTitles(locals: App.Locals, userId: string, fromDate: Date, toDate: Date): Promise<number> {
    let offset = 0;
    let total = 0;
    let updated = 0;
    let skippedNoTitle = 0;
    let skippedNoRecord = 0;
    // eBay rejects end dates at or after the current time, so leave a small margin for clock skew.
    const fulfillmentEnd = new Date(Math.min(toDate.getTime(), Date.now() - 60 * 1000));

    try {
        do {
            const result = await fetchFulfillmentOrdersPage(locals, fromDate, fulfillmentEnd, FULFILLMENT_PAGE_SIZE, offset);
            if (!result.ok) {
                console.warn(`Fulfillment order lookup failed status:${result.status} body:${result.message}`);
                break;
            }

            total = result.total;
            const orders = result.orders;
            if (orders.length === 0) break;

            for (const order of orders) {
                for (const line of asArray<any>(order.lineItems)) {
                    if (!line.legacyItemId || !line.title) { skippedNoTitle++; continue; }
                    const status = await updateEbayMetadata(userId, String(line.legacyItemId), { title: String(line.title) }, false);
                    if (status === StatusCodes.OK) updated++;
                    else skippedNoRecord++;
                }
            }

            offset += orders.length;
        } while (offset < total);
    } catch (error) {
        console.error('backfillItemTitles error:', error);
    }

    console.log(`backfillItemTitles updated ${updated} titles, skipped noTitleOnLine:${skippedNoTitle} noMatchingRecord:${skippedNoRecord}, fulfillmentTotal:${total} for userId:${userId}`);
    return updated;
}

// Imports every completed seller order in the range into the metadata table (sale date, price, fees, shipping).
export async function syncEbayOrdersForRange(locals: App.Locals, fromDate: Date, toDate: Date): Promise<{ ok: true; synced: number } | { ok: false; status: number; message: string }> {
    const userId = locals?.session?.userId;
    if (!userId) {
        return { ok: false, status: 401, message: 'Not authenticated' };
    }

    console.log(`syncEbayOrdersForRange started for userId:${userId}`);
    let synced = 0;

    const earliestAllowed = new Date(Date.now() - ORDER_SYNC_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
    if (fromDate < earliestAllowed) {
        console.warn(`syncEbayOrdersForRange clamped fromDate ${fromDate.toISOString()} to ${earliestAllowed.toISOString()} (Fulfillment API two-year limit)`);
    }
    let windowStart = fromDate < earliestAllowed ? earliestAllowed : fromDate;

    while (windowStart < toDate) {
        const windowEnd = new Date(Math.min(windowStart.getTime() + ORDER_SYNC_WINDOW_DAYS * 24 * 60 * 60 * 1000, toDate.getTime()));

        let page = 1;
        let hasMore = true;
        while (hasMore) {
            const result = await fetchFulfillmentOrdersPage(locals, windowStart, windowEnd, ORDER_SYNC_PAGE_SIZE, (page - 1) * ORDER_SYNC_PAGE_SIZE);
            if (!result.ok) return result;
            if (result.orders.length === 0) break;

            // Finances calls are slow and rate limited, so run them in small parallel batches.
            for (let i = 0; i < result.orders.length; i += FINANCES_BATCH_SIZE) {
                const batch = result.orders.slice(i, i + FINANCES_BATCH_SIZE).map(toSoldOrderView);
                const finances = await Promise.all(batch.map((order: any) => getTransactions(locals, order.OrderID)));

                for (let j = 0; j < batch.length; j++) {
                    const order = batch[j];
                    const itemId = getItemIdFromTransaction(order.TransactionArray?.Transaction);
                    if (!itemId) continue;

                    const finance = finances[j];
                    const financeTransactions = 'data' in finance && finance.status === 200 && Array.isArray(finance.data?.transactions)
                        ? finance.data.transactions
                        : null;

                    const metadata = buildOrderMetadata(order, financeTransactions);
                    if (!metadata.title) metadata.title = await fetchItemTitle(locals, String(itemId));

                    const status = await updateEbayMetadata(userId, String(itemId), metadata, true);
                    if (status !== StatusCodes.OK) {
                        return { ok: false, status: 500, message: `Failed to save eBay order item ${itemId}` };
                    }
                    synced++;
                }
            }

            hasMore = result.hasMore;
            page++;
        }

        windowStart = windowEnd;
    }

    await backfillItemTitles(locals, userId, fromDate, toDate);

    return { ok: true, synced };
}

export async function buildEbayAuthURL(state?: string): Promise<Result<string>> {
    console.log('buildEbayAuthURL called');

    const EBAY_CLIENT_ID = env.EBAY_CLIENT_ID;
    const EBAY_RU_NAME = env.EBAY_RU_NAME;
    const headers = {
        'Content-Type': 'application/json',
        'Content-language': 'en-US',
    };

    // TODO implement state param at some point
    const qsParams = new URLSearchParams({
        client_id: EBAY_CLIENT_ID ?? '',
        redirect_uri: EBAY_RU_NAME ?? '',
        response_type: 'code',
        scope: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment',
        prompt: 'login' // forces user to login each time for testing purposes
    });
    console.log('eBay OAuth requested scopes:', qsParams.get('scope'));

    if (state) {
        qsParams.set('state', state);
    }

    const endpoint = `${env.EBAY_AUTH_ENDPOINT}oauth2/authorize?${qsParams.toString()}`;

    // Redirect the client to the eBay authorization endpoint
    return {
        status: 'success',
        data: endpoint
    };
}

export async function getTokensFromEbayResponse(locals: App.Locals, url: URL): Promise<Result<EbayTokens>> {
    console.log('eBay authorization-code token exchange started');
    // If you need to access session data, you can do so here
    const userId = locals?.session?.userId;
    console.log(`eBay Auth Success Callback userId: ${userId}`);

    const code = url.searchParams.get('code');

    if (!code) {
        return {
            status: 'error',
            message: 'Authorization code not found.'
        };
    }

    // Prepare token request
    const clientId = env.EBAY_CLIENT_ID;
    const clientSecret = env.EBAY_CLIENT_SECRET;
    const redirectUri = env.EBAY_RU_NAME;

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const params = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri
    });

    try {
        const response = await fetch(env.EBAY_API_ENDPOINT + 'identity/v1/oauth2/token', {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${basicAuth}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: params.toString()
        });

        const data = await response.json();

        if (!response.ok) {
            return {
                status: 'error',
                message: data
            };
        }

        console.log('eBay OAuth authorization-code granted scope:', data.scope ?? '(not returned)');

        const { access_token, refresh_token, expires_in } = data;

        console.log(`eBay Auth expires_in: ${expires_in}`);

        // // Update eBay token in the database
        // const status = await updateEbayToken(userId || '', access_token, refresh_token, expires_in);

        // if (status !== StatusCodes.OK) {
        //     return {
        //         status: 'error',
        //         message: 'Failed to update eBay token.'
        //     };
        // }

        // Return token response
        return {
            status: 'success',
            data: { access_token, refresh_token, expires_in }
        };
    } catch (error) {
        console.error('Error exchanging code for token:', error);
        return {
            status: 'error',
            message: 'Internal server error'
        };
    }
}

// Exchange the saved refresh token for fresh credentials, persist them, and update this request's locals.
export async function refreshEbayToken(locals: App.Locals): Promise<boolean> {
    console.log(`refreshEbayToken called`);
    // Build the OAuth refresh request using the application's eBay credentials.
    const clientId = env.EBAY_CLIENT_ID;
    const clientSecret = env.EBAY_CLIENT_SECRET;

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const params = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: locals.ebayRefreshToken || '',
        scope: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment'
    });

    try {
        const refreshResponse = await fetch(env.EBAY_API_ENDPOINT + 'identity/v1/oauth2/token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': `Basic ${basicAuth}`,
            },
            body: params.toString()
        });

        const data = await refreshResponse.json();

        if (!refreshResponse.ok) {
            console.error('eBay token refresh failed:', JSON.stringify(data));
            return false;
        }

        console.log('eBay OAuth refresh granted scope:', data.scope ?? '(not returned)');

        if (refreshResponse.ok) {
            const userId = locals?.session?.userId;
            if (!userId) {
                throw new Error('Missing userId while refreshing eBay token');
            }
            console.log(`refreshEbayToken userId: ${userId}`);
            console.log(`New expires in: ${data.expires_in}`);

            // Persist whichever credentials eBay returned, then use them for subsequent calls in this request.
            await updateEbayToken({
                userId,
                ...(data.access_token ? { accessToken: data.access_token } : {}),
                ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
                ...(data.expires_in ? { expiresIn: Number(data.expires_in) } : {})
            });
            if (data.access_token) locals.ebayAccessToken = data.access_token;
            if (data.refresh_token) locals.ebayRefreshToken = data.refresh_token;
            return true;
        } else {
            // Handle error, e.g., if the refresh token is also expired or revoked
            // In this case, you must re-authenticate the user.
            console.error('Refresh token failed', data);
            // tokenStore = { accessToken: null, refreshToken: null, expiresAt: 0 };
            throw new Error('Could not refresh eBay access token. Re-authentication required.');
        }
    } catch (error) {
        console.error('Error refreshing eBay token:', error);
        throw error;
    }
}

export async function getBrowseApiToken(userId: string): Promise<Result<{ access_token: string; expires_in: number; }>> {
    console.log(`getBrowseApiToken called for userId: ${userId}`);

    const clientId = env.EBAY_CLIENT_ID;
    const clientSecret = env.EBAY_CLIENT_SECRET;

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const browseParams = new URLSearchParams({
        grant_type: 'client_credentials',
        scope: 'https://api.ebay.com/oauth/api_scope'
    });

    console.log(`Requesting BROWSE API token`);

    try {
        const browseResponse = await fetch(env.EBAY_API_ENDPOINT + 'identity/v1/oauth2/token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': `Basic ${basicAuth}`,
            },
            body: browseParams.toString()
        });

        const browseData = await browseResponse.json();

        if (!browseResponse.ok) {
            console.error("Browse API token request failed:", browseData);
            return {
                status: 'error',
                message: JSON.stringify(browseData)
            };
        }

        console.log('BROWSE API token retrieved');

        // Store token to database
        await updateEbayToken({
            userId,
            browseToken: browseData.access_token,
            browseExpiresIn: browseData.expires_in
        });

        return {
            status: 'success',
            data: {
                access_token: browseData.access_token,
                expires_in: browseData.expires_in
            }
        };
    } catch (error) {
        console.error('Error fetching Browse API token:', error);
        return {
            status: 'error',
            message: `Error fetching Browse API token: ${error}`
        };
    }
}

export async function getTransactions(locals: App.Locals, orderId: string): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    // console.log(`getTransactions called, using access token: ${locals.ebayAccessToken}`);

    const headers = {
        'Accept-Language': 'en-US',
        'Authorization': `Bearer ${locals.ebayAccessToken}`,
    };

    const qsParams = new URLSearchParams({
        filter: `orderId:{${orderId}}`
    });

    const endpoint = `${env.EBAY_APIZ_ENDPOINT}sell/finances/v1/transaction`;

    // console.log('getTransactions endpoint:', JSON.stringify(endpoint));
    // console.log('getTransactions headers:', JSON.stringify(headers));

    // console.log(`getTransactions called with ebayAccessToken=${locals.ebayAccessToken}`);

    try {
        const transactions: any[] = [];
        const transactionKeys = new Set<string>();
        let offset = 0;
        let data: any;
        do {
            if (offset > 0) qsParams.set('offset', String(offset));
            const response = await fetch(`${endpoint}?${qsParams.toString()}`, { method: 'GET', headers });
            if (!response.ok) {
                const errorData = await response.json();
                console.error(`eBay Finance request failed for order ${orderId}: HTTP ${response.status}`);
                return { status: response.status, message: JSON.stringify(errorData) };
            }
            data = await response.json();
            const pageTransactions = data.transactions ?? [];
            if (!Array.isArray(pageTransactions) || (data.next && pageTransactions.length === 0)) {
                console.error(`Invalid eBay Finance transaction page for order ${orderId} at offset ${offset}`);
                return { status: 502, message: 'Invalid eBay Finance transaction page' };
            }
            for (const transaction of pageTransactions) {
                if (!transaction.transactionId || !transaction.transactionType) continue;
                const key = `${transaction.transactionType}:${transaction.transactionId}`;
                if (transactionKeys.has(key)) {
                    console.error(`Duplicate eBay Finance transaction for order ${orderId} at offset ${offset}`);
                    return { status: 502, message: 'Duplicate eBay Finance transaction' };
                }
                transactionKeys.add(key);
            }
            transactions.push(...pageTransactions);
            offset += pageTransactions.length;
            if (data.next && (offset >= 10000 || (typeof data.total === 'number' && offset >= data.total))) {
                console.error(`Invalid eBay Finance pagination for order ${orderId} at offset ${offset}`);
                return { status: 502, message: 'Invalid eBay Finance pagination' };
            }
        } while (data.next);

        if (typeof data.total === 'number' && transactions.length < data.total) {
            console.error(`Incomplete eBay Finance transactions for order ${orderId}: received ${transactions.length} of ${data.total}`);
            return { status: 502, message: 'Incomplete eBay Finance transactions' };
        }
        return { status: 200, data: { ...data, transactions } };
    } catch (error) {
        console.error('Error retrieveAllInventoryItems:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

// export async function retrieveAllOffers(locals: App.Locals): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
//     console.log(`retrieveAllOffers called, using access token: ${locals.ebayAccessToken}`);

//     // Call the retrieveAllInventoryItems to retrieve the SKUs
//     const inventoryResponse = await retrieveAllInventoryItems(locals);
//     if (inventoryResponse.status != 200) {
//         console.log('Failed to retrieve inventory items, cannot proceed to get offers.');
//         return inventoryResponse;
//     }

//     // We have the inventory items, now retrieve the offers
//     // For simplicity, let's assume we want to get offers for each SKU
//     let skus: string[] = [];
//     if ('data' in inventoryResponse && inventoryResponse.status === 200 && 'inventoryItems' in inventoryResponse.data) {
//         skus = inventoryResponse.data.inventoryItems.map((item: any) => item.sku);
//         console.log(`Retrieved SKUs: ${JSON.stringify(skus)}`);
//     } else {
//         console.log('No inventory items found or error occurred.');
//         return inventoryResponse;
//     }

//     const headers = {
//         'Accept-Language': 'en-US',
//         'Authorization': `Bearer ${locals.ebayAccessToken}`,
//     };

//     let offers: any[] = [];

//     for (const sku of skus) {
//         console.log(`Processing SKU: ${sku}`);

//         const qsParams = new URLSearchParams({ sku: sku });

//         const endpoint = `${env.EBAY_API_ENDPOINT + 'sell/inventory/v1/offer'}?${qsParams.toString()}`;

//         try {
//             const offerResponse = await fetch(endpoint, {
//                 method: 'GET',
//                 headers: headers
//             });

//             const data = await offerResponse.json();

//             if (offerResponse.ok) {
//                 console.log(`data: ${JSON.stringify(data)}`);
//                 console.log(`refreshResponse.status: ${JSON.stringify(offerResponse.status)}`);

//                 // add the offer data to an array to return later
//                 offers.push({
//                     sku: sku,
//                     data: data.offers[0]
//                 });
//             }
//             console.log(`retrieveAllOffers for SKU ${sku} Callback data: ${JSON.stringify(data)}`);
//         } catch (error) {
//             console.error('Error retrieveAllOffers for SKU:', sku, error);
//             return {
//                 status: 500,
//                 data: offers
//             };
//         }
//     }

//     return {
//         status: 200,
//         data: offers
//     };
// }

export async function getMyEbaySellingActive(locals: App.Locals, page: number = 1, entriesPerPage: number = 20): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    console.log(`getMyEbaySellingActive called for page: ${page}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
    };

    console.log('getMyEbaySellingActive headers:', JSON.stringify(headers));

    // Now build the XML body for the request
    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <ActiveList>
            <Sort>StartTimeDescending</Sort>
            <Pagination>
                <EntriesPerPage>${entriesPerPage}</EntriesPerPage>
                <PageNumber>${page}</PageNumber>
            </Pagination>
        </ActiveList>
    </GetMyeBaySellingRequest>`;

    // console.log('getMyEbaySellingActive xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
            // console.log(`getMyEbaySellingActive data: ${JSON.stringify(jsonData)}`);
            // console.log(`getMyEbaySellingActive response.status: ${JSON.stringify(response.status)}`);

            // The Trading API returns HTTP 200 even on failure (e.g. expired token)
            const ack = jsonData.GetMyeBaySellingResponse?.Ack;
            if (ack !== 'Success' && ack !== 'Warning') {
                console.error('getMyEbaySellingActive eBay error:', JSON.stringify(jsonData.GetMyeBaySellingResponse?.Errors));
                return {
                    status: 401,
                    message: JSON.stringify(jsonData.GetMyeBaySellingResponse?.Errors)
                };
            }

            // See if any active items were returned
            if (!jsonData.GetMyeBaySellingResponse?.ActiveList?.ItemArray?.Item) {
                console.log('No active items found in the response.');
                return {
                    status: response.status,
                    data: jsonData
                };
            }

            const userId = locals?.session?.userId || '';

            // A single listing is parsed as an object rather than an array
            const activeItems = jsonData.GetMyeBaySellingResponse.ActiveList.ItemArray.Item;
            if (!Array.isArray(activeItems)) {
                jsonData.GetMyeBaySellingResponse.ActiveList.ItemArray.Item = [activeItems];
            }

            // Limit parallel metadata writes while avoiding a serial database round trip per item.
            const processItem = async (item: any): Promise<boolean> => {
                if (!item.ItemID) {
                    console.error('Active eBay item is missing ItemID');
                    return false;
                }
                const itemId = String(item.ItemID);
                const startDate = new Date(item.ListingDetails.StartTime);

                const picture = item.PictureDetails?.PictureURL ?? item.PictureURL ?? item.GalleryURL;
                const status = await updateActiveEbayItem(userId, itemId, {
                    listedTime: startDate,
                    ...(item.Title ? { title: String(item.Title) } : {}),
                    ...(picture ? { pictureURL: String(Array.isArray(picture) ? picture[0] : picture) } : {})
                }, true);
                if (status !== StatusCodes.OK) {
                    console.error(`Failed to insert active eBay item for itemId:${itemId}`);
                    return false;
                }

                // Gather the metadata for the item and combine it into the returned JSON
                const metadata = await getEbayMetadata(userId, itemId);

                if (!metadata.ok) {
                    if (metadata.code !== StatusCodes.NotFound) {
                        console.error(`Failed to retrieve eBay metadata for itemId:${itemId}`, metadata.code);
                        return false;
                    }
                    // Create empty metadata object
                    item.Metadata = {};
                }
                else {
                    // Must have gotten metadata back so combine the data into the item
                    item.Metadata = metadata.data;
                }
                return true;
            };
            const activePage = jsonData.GetMyeBaySellingResponse.ActiveList.ItemArray.Item;
            for (let index = 0; index < activePage.length; index += 10) {
                const results = await Promise.all(activePage.slice(index, index + 10).map(processItem));
                if (results.some((result) => !result)) return { status: 500, data: {} };
            }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            console.log(`getMyEbaySellingActive data: ${JSON.stringify(data)}`);
            console.log(`getMyEbaySellingActive response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: JSON.stringify(data)
            };
        }
    } catch (error) {
        console.error('Error getMyEbaySellingActive:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

function extractLegacyEbayItemId(item: any): string {
    if (!item) return '';

    const rawValue = item.legacyItemId ?? item.itemId ?? item.itemHref ?? item.itemWebUrl ?? '';
    if (typeof rawValue !== 'string' || rawValue.trim() === '') return '';

    const decoded = decodeURIComponent(rawValue);
    const parts = decoded.split('|').map((part) => part.trim()).filter(Boolean);

    if (parts.length >= 2) {
        const maybeId = parts[parts.length - 2];
        if (/^\d+$/.test(maybeId)) return maybeId;
    }

    if (parts.length === 1 && /^\d+$/.test(parts[0])) {
        return parts[0];
    }

    const match = decoded.match(/(\d{8,})/);
    return match ? match[1] : rawValue;
}

export async function findItemsByKeywords(locals: App.Locals, keywords: string, page: number = 1, sortOrder: string = 'newlyListed', limit: number = 20): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    console.log(`findItemsByKeywords called with keywords: ${keywords}, page: ${page}, sortOrder: ${sortOrder}`);

    // Browse API uses offset-based pagination, not page numbers
    // offset = (page - 1) * limit
    const offset = (page - 1) * limit;

    console.log('findItemsByKeywords locals.ebaySellerUsername:', locals.ebaySellerUsername);
    const qsParams = new URLSearchParams({
        q: keywords,
        limit: limit.toString(),
        offset: offset.toString(),
        sort: sortOrder,
        filter: `sellers:{${locals.ebaySellerUsername}},buyingOptions:{AUCTION|FIXED_PRICE}`
    });

    const endpoint = `${env.EBAY_API_ENDPOINT}buy/browse/v1/item_summary/search?${qsParams.toString()}`;

    // Browse API search endpoint requires OAuth Bearer token
    const browseToken = locals.ebayBrowseToken;
    if (!browseToken) {
        console.error('No eBay browse token available for search');
        return {
            status: 401,
            message: 'eBay authentication required'
        };
    }

    const headers: Record<string, string> = {
        'Authorization': `Bearer ${browseToken}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
        'Accept': 'application/json',
        'Accept-Language': 'en-US'
    };

    console.log('findItemsByKeywords endpoint:', endpoint);
    console.log('findItemsByKeywords headers:', JSON.stringify(headers));

    try {
        const response = await fetch(endpoint, {
            method: 'GET',
            headers: headers
        });

        // Get the raw text first to inspect what's being returned
        const textData = await response.text();
        // console.log('findItemsByKeywords raw response status:', response.status);
        // console.log('findItemsByKeywords raw response text:', textData.substring(0, 500));

        if (!response.ok) {
            console.error('findItemsByKeywords error response:', textData);
            return {
                status: response.status,
                message: textData
            };
        }

        // Try to parse as JSON
        let data;
        try {
            data = JSON.parse(textData);
        } catch (parseError) {
            console.error('Failed to parse JSON response:', parseError);
            console.error('Response text:', textData.substring(0, 1000));
            return {
                status: 500,
                message: `Invalid JSON response from eBay API: ${textData.substring(0, 500)}`
            };
        }

        console.log('findItemsByKeywords parsed data:', JSON.stringify(data, null, 2));

        // Check if any items were returned
        if (!data.itemSummaries || data.itemSummaries.length === 0) {
            console.log('No items found for keywords:', keywords);
            return {
                status: response.status,
                data: {
                    itemSummaries: [],
                    itemCount: 0
                }
            };
        }

        const userId = locals?.session?.userId || '';

        for (const item of data.itemSummaries) {
            const itemId = extractLegacyEbayItemId(item) || item.ItemID || item.itemId || item.legacyItemId || '';
            item.itemId = itemId;
            console.log(`Processing itemId: ${itemId} for keywords: ${keywords}`);
            // const startDate = new Date(item.ListingDetails.StartTime);

            // const status = await updateActiveEbayItem(userId, itemId, startDate, true);
            // if (status !== StatusCodes.OK) {
            //     console.error(`Failed to insert active eBay item for itemId:${itemId}`);
            //     return {
            //         status: 500,
            //         data: {}
            //     };
            // }

            // Gather the metadata for the item and combine it into the returned JSON
            const metadata = await getEbayMetadata(userId, itemId);

            if (!metadata.ok) {
                if (metadata.code !== StatusCodes.NotFound) {
                    console.error(`Failed to retrieve eBay metadata for itemId:${itemId}`, metadata.code);
                    return { status: 500, message: 'Failed to retrieve eBay item metadata' };
                }
                // Create empty metadata object
                item.Metadata = {};
            }
            else {
                // Must have gotten metadata back so combine the data into the item
                item.Metadata = metadata.data;
            }
        }


        const itemCount = data.itemSummaries.length;
        console.log(`Found ${itemCount} items for keywords: ${keywords}`);

        return {
            status: response.status,
            data: data
        };
    } catch (error) {
        console.error('Error findItemsByKeywords:', error);
        return {
            status: 500,
            message: `Error performing keyword search: ${error}`
        };
    }
}

export async function getMyEbaySellingUnsold(locals: App.Locals, page: number = 1): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    // console.log(`getMyEbaySellingUnsold called, using access token: ${locals.ebayAccessToken}, for page: ${page}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
    };

    // console.log('getMyEbaySellingUnsold headers:', JSON.stringify(headers));

    // Now build the XML body for the request
    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <UnsoldList>
            <Include>true</Include>
            <Sort>StartTimeDescending</Sort>
            <Pagination>
                <EntriesPerPage>20</EntriesPerPage>
                <PageNumber>${page}</PageNumber>
            </Pagination>
        </UnsoldList>
    </GetMyeBaySellingRequest>`;

    const options = {
        // ... other options
        isArray: (name: string, jpath: any, isLeafNode: any, isAttribute: any) => {
            // Force 'item' tag to always be an array
            if (name === "Item") {
            return true;
            }
            return false; 
        }
    };

    // console.log('getMyEbaySellingUnsold xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser(options);
            // console.log(`getMyEbaySellingUnsold XMLdata: ${data}`);
            const jsonData = parser.parse(data);
            // console.log(`getMyEbaySellingUnsold data: ${JSON.stringify(jsonData)}`);
            // console.log(`getMyEbaySellingUnsold response.status: ${JSON.stringify(response.status)}`);

            // See if any unsold items were returned
            if (!jsonData.GetMyeBaySellingResponse?.UnsoldList) {
                console.log('No sold items found in the response.');
                return {
                    status: response.status,
                    data: {}
                };
            }

            const userId = locals?.session?.userId || '';

            // Update: Store unsold items in the database
            // for (const item of jsonData.GetMyeBaySellingResponse.ActiveList.ItemArray.Item) {
            //     const itemId = item.ItemID;
            //     const startDate = new Date(item.ListingDetails.StartTime);

            //     const status = await updateActiveEbayItem(userId, itemId, startDate, true);
            //     if (status !== StatusCodes.OK) {
            //         console.error(`Failed to insert active eBay item for itemId:${itemId}`);
            //         return {
            //             status: 500,
            //             data: {}
            //         };
            //     }

            //     // Gather the metadata for the item and combine it into the returned JSON
            //     const metadata = await getEbayMetadata(userId, itemId);

            //     if (!metadata.ok) {
            //         // Create empty metadata object
            //         item.Metadata = {};
            //     }
            //     else {
            //         // Must have gotten metadata back so combine the data into the item
            //         item.Metadata = metadata.data;
            //     }
            // }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            console.log(`getMyEbaySellingUnsold data: ${JSON.stringify(data)}`);
            console.log(`getMyEbaySellingUnsold response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: JSON.stringify(data)
            };
        }
    } catch (error) {
        console.error('Error getMyEbaySellingUnsold:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

export async function getMyEbaySellingScheduled(locals: App.Locals, page: number = 1): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    console.log(`getMyEbaySellingScheduled called, using access token: ${locals.ebayAccessToken}, for page: ${page}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
    };

    console.log('getMyEbaySellingScheduled headers:', JSON.stringify(headers));

    // Now build the XML body for the request
    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <ScheduledList>
            <Sort>StartTimeDescending</Sort>
            <Pagination>
                <EntriesPerPage>20</EntriesPerPage>
                <PageNumber>${page}</PageNumber>
            </Pagination>
        </ScheduledList>
    </GetMyeBaySellingRequest>`;

    console.log('getMyEbaySellingScheduled xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
            console.log(`getMyEbaySellingScheduled data: ${JSON.stringify(jsonData)}`);
            console.log(`getMyEbaySellingScheduled response.status: ${JSON.stringify(response.status)}`);

            // See if any active items were returned
            if (!jsonData.GetMyeBaySellingResponse?.ScheduledList) {
                console.log('No scheduled items found in the response.');
                return {
                    status: response.status,
                    data: {}
                };
            }

            const userId = locals?.session?.userId || '';

            // // Update: Store active items in the database
            // for (const item of jsonData.GetMyeBaySellingResponse.ActiveList.ItemArray.Item) {
            //     const itemId = item.ItemID;
            //     const startDate = new Date(item.ListingDetails.StartTime);

            //     const status = await updateActiveEbayItem(userId, itemId, startDate, true);
            //     if (status !== StatusCodes.OK) {
            //         console.error(`Failed to insert active eBay item for itemId:${itemId}`);
            //         return {
            //             status: 500,
            //             data: {}
            //         };
            //     }

            //     // Gather the metadata for the item and combine it into the returned JSON
            //     const metadata = await getEbayMetadata(userId, itemId);

            //     if (metadata === StatusCodes) {
            //         // Do nothing here, just a type guard
            //     }
            //     else {
            //         // Must have gotten metadata back so combine the data into the item
            //         item.Metadata = metadata;
            //     }
            // }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            console.log(`getMyEbaySellingScheduled data: ${JSON.stringify(data)}`);
            console.log(`getMyEbaySellingScheduled response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: JSON.stringify(data)
            };
        }
    } catch (error) {
        console.error('Error getMyEbaySellingScheduled:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

export async function getMyEbaySellingSold(locals: App.Locals, page: number): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    console.log(`getMyEbaySellingSold called, using access token: ${locals.ebayAccessToken}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
    };

    console.log('getMyEbaySellingSold headers:', JSON.stringify(headers));

    // Now build the XML body for the request
    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <SoldList>
            <DurationInDays>60</DurationInDays>
            <Sort>EndTimeDescending</Sort>
            <Pagination>
                <EntriesPerPage>20</EntriesPerPage>
                <PageNumber>${page}</PageNumber>
            </Pagination>
        </SoldList>
    </GetMyeBaySellingRequest>`;

    console.log('getMyEbaySellingSold xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
            // console.log(`getMyEbaySellingSold data: ${JSON.stringify(jsonData)}`);
            // console.log(`getMyEbaySellingSold response.status: ${JSON.stringify(response.status)}`);

            // Update: Store sold items in the database
            // See if any sold items were returned
            if (!jsonData.GetMyeBaySellingResponse?.SoldList) {
                console.log('No sold items found in the response.');
                return {
                    status: response.status,
                    data: {}
                };
            }

            // for (const item of jsonData.GetMyeBaySellingResponse.SoldList.ItemArray.Item) {
            //     const itemId = item.ItemID;
            //     const startDate = new Date(item.ListingDetails.StartTime);

            //     const status = await insertSoldEbayItems(itemId, startDate);
            //     if (status !== StatusCodes.OK) {
            //         console.error(`Failed to insert sold eBay item for itemId:${itemId}`);
            //         return {
            //             status: 500,
            //             data: {}
            //         };
            //     }

            //     // Gather the metadata for the item and combine it into the returned JSON
            //     const metadata = await getEbayMetadata(itemId);

            //     if (metadata === StatusCodes) {
            //         // Do nothing here, just a type guard
            //     }
            //     else {
            //         // Must have gotten metadata back so combine the data into the item
            //         item.Metadata = metadata;
            //     }
            // }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            console.log(`getMyEbaySellingActive data: ${JSON.stringify(data)}`);
            console.log(`getMyEbaySellingActive response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: JSON.stringify(data)
            };
        }
    } catch (error) {
        console.error('Error getMyEbaySellingActive:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

export async function getMyEbayOrders(locals: App.Locals, page: number): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    // console.log(`getMyEbayOrders called, using access token: ${locals.ebayAccessToken}`);

    const traceItemId = env.EBAY_ORDER_TRACE_ITEM_ID;
    if (traceItemId) {
        console.log(`[eBay order trace] Checking item ${traceItemId} on Sold page ${page}.`);
    }

    const nowDate = new Date();
    const pastDate = new Date(nowDate.getTime() - (90 * 24 * 60 * 60 * 1000)); // 90 days ago

    try {
        const result = await fetchFulfillmentOrdersPage(locals, pastDate, nowDate, 20, (page - 1) * 20);
        if (!result.ok) {
            if (traceItemId) console.error(`[eBay order trace] Fulfillment getOrders failed with HTTP ${result.status}.`);
            return { status: result.status, message: result.message };
        }

        const orders = result.orders.map(toSoldOrderView);
        if (orders.length === 0) {
            console.log('No orders found in the response.');
            return { status: 200, data: {} };
        }

        const jsonData = {
            GetOrdersResponse: {
                OrderArray: { Order: orders },
                PaginationResult: {
                    TotalNumberOfEntries: result.total,
                    TotalNumberOfPages: Math.ceil(result.total / 20)
                }
            }
        };

        // Parallelize the calls to getMyEbayItem for each order item as they are slow!
        // Step 1: Create an array of Promises
        const itemPromises = orders.map((item: any) => {
            const itemId = getItemIdFromTransaction(item.TransactionArray?.Transaction);
            if (!itemId) {
                console.error('Invalid order item structure, missing ItemID:', JSON.stringify(item));
                return Promise.resolve({ status: 500, message: 'Invalid order item structure' });
            }
            return getMyEbayItem(locals, itemId, ["PictureDetails", "ListingDetails"]);
        });

        // Step 2: Await all promises in parallel
        const itemResults = await Promise.all(itemPromises);

        // Step 3: Map results back to orders
        orders.forEach((item: any, index: number) => {
            const itemData = itemResults[index];

            if ('data' in itemData && itemData.status === 200 && itemData.data.GetItemResponse?.Item) {
                const ebayItem = itemData.data.GetItemResponse.Item;
                item.PictureURL = ebayItem.PictureDetails?.PictureURL?.[0];
                item.StartTime = ebayItem.ListingDetails?.StartTime;
                item.EndTime = ebayItem.ListingDetails?.EndTime;
            }
        });

        // Parallelize the calls to getTransactions for each order item as they are slow!
        // This contains details about the transaction including fees
        // Step 1: Create an array of Promises
        const transactionPromises = orders.map((item: any) => {
            const orderId = item.OrderID;
            return getTransactions(locals, orderId);
        });

        // Step 2: Await all promises in parallel
        const transactionResults = await Promise.all(transactionPromises);

        if (traceItemId) {
            const index = orders.findIndex((order: any) =>
                asArray<any>(order.TransactionArray?.Transaction)
                    .some((transaction: any) => String(transaction.Item?.ItemID) === traceItemId)
            );
            if (index === -1) {
                console.log(`[eBay order trace] Item ${traceItemId} is not on Sold page ${page}.`);
            } else {
                const order = orders[index];
                const itemResult = itemResults[index];
                const financeResult = transactionResults[index];
                const item = 'data' in itemResult ? itemResult.data?.GetItemResponse?.Item : undefined;
                const finance = 'data' in financeResult ? financeResult.data : undefined;
                console.log('[eBay order trace]', JSON.stringify({
                    itemId: traceItemId,
                    order: {
                        orderId: order.OrderID,
                        orderStatus: order.OrderStatus,
                        returnStatus: order.ReturnStatus,
                        transactions: asArray<any>(order.TransactionArray?.Transaction)
                            .filter((transaction: any) => String(transaction.Item?.ItemID) === traceItemId)
                            .map((transaction: any) => ({
                                itemId: transaction.Item?.ItemID,
                                transactionId: transaction.TransactionID,
                                transactionPrice: transaction.TransactionPrice,
                                actualShippingCost: transaction.ActualShippingCost,
                                finalValueFee: transaction.FinalValueFee,
                                returnStatus: transaction.ReturnStatus
                            }))
                    },
                    item: {
                        status: itemResult.status,
                        itemId: item?.ItemID,
                        returnStatus: item?.ReturnStatus,
                        startTime: item?.ListingDetails?.StartTime,
                        endTime: item?.ListingDetails?.EndTime
                    },
                    finance: {
                        status: financeResult.status,
                        total: finance?.total,
                        limit: finance?.limit,
                        offset: finance?.offset,
                        hasNextPage: Boolean(finance?.next),
                        transactions: Array.isArray(finance?.transactions)
                            ? finance.transactions.map((transaction: any) => ({
                                transactionId: transaction.transactionId,
                                transactionType: transaction.transactionType,
                                transactionDate: transaction.transactionDate,
                                bookingEntry: transaction.bookingEntry,
                                amount: transaction.amount,
                                totalFeeAmount: transaction.totalFeeAmount,
                                feeType: transaction.feeType,
                                orderId: transaction.orderId
                            }))
                            : null
                    }
                }));
            }
        }

        // Step 3: Map results back to orders
        orders.forEach((item: any, index: number) => {
            const itemData = transactionResults[index];

            if ('data' in itemData && itemData.status === 200 && itemData.data?.transactions) {

                // Find out how much to buy the shipping label for this order
                const shippingLabel = itemData.data?.transactions.filter((transaction: { transactionType: string; }) => {
                    return transaction.transactionType === "SHIPPING_LABEL";
                });

                item.shippingLabelCost = shippingLabel.reduce((sum: number, transaction: any) =>
                    sum + (transaction.bookingEntry === 'CREDIT' ? -1 : 1) * Math.abs(toNumber(transaction.amount?.value)), 0);

                // Find put the add free price
                const nonSaleCharge = itemData.data?.transactions.filter((transaction: any) => {
                    return transaction.transactionType === "NON_SALE_CHARGE" && transaction.feeType === "AD_FEE";
                });

                item.addFeeGeneral = nonSaleCharge.reduce((sum: number, transaction: any) =>
                    sum + (transaction.bookingEntry === 'CREDIT' ? -1 : 1) * Math.abs(toNumber(transaction.amount?.value)), 0);

                // Find the final value fee
                const finalValueFee = itemData.data?.transactions.filter((transaction: any) => {
                    return transaction.transactionType === "SALE";
                });

                item.finalValueFee = 0;
                if (finalValueFee.length > 0) {
                    item.finalValueFee = finalValueFee[0].totalFeeAmount?.value ?? 0;
                }
            }
        });

        const userId = locals?.session?.userId || '';

        // Gather the metadata for the item and combine it into the returned JSON
        for (const [index, item] of orders.entries()) {
            const itemId = getItemIdFromTransaction(item.TransactionArray?.Transaction);
            if (!itemId) continue;
            const finance = transactionResults[index];
            const orderTransactions = asArray<any>(item.TransactionArray?.Transaction);
            let ledger: TransactionLedger | undefined;
            if (orderTransactions.length !== 1) {
                console.warn(`Skipping eBay Finance ledger for item ${itemId}: order contains multiple line items.`);
            } else if ('data' in finance && finance.status === 200 && Array.isArray(finance.data?.transactions)) {
                ledger = buildTransactionLedger(finance.data.transactions, String(item.OrderID));
                if (!ledger) console.warn(`No usable eBay Finance ledger for item ${itemId}.`);
            } else {
                console.error(`Failed to retrieve eBay Finance transactions for item ${itemId}: HTTP ${finance.status}`);
            }

            if (ledger) {
                const status = await updateEbayMetadata(userId, itemId, { transactionLedger: ledger }, true);
                if (status !== StatusCodes.OK) {
                    throw new Error(`Failed to save eBay Finance ledger for item ${itemId}`);
                }
            }
            const metadata = await getEbayMetadata(userId, itemId);

            if (!metadata.ok) {
                if (metadata.code !== StatusCodes.NotFound) {
                    throw new Error(`Failed to read eBay metadata for item ${itemId}`);
                }
                item.Metadata = {};
            }
            else {
                item.Metadata = metadata.data;
                if (!ledger) delete item.Metadata.transactionLedger;
            }
        };

        // console.log(`getMyEbayOrders data: ${JSON.stringify(jsonData)}`);

        return {
            status: 200,
            data: jsonData
        };
    } catch (error) {
        console.error('Error getMyEbayOrders:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

export async function getMyEbayOrdersDates(locals: App.Locals, toDate: Date, fromDate: Date): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    // console.log(`getMyEbayOrdersDates called, using access token: ${locals.ebayAccessToken}`);

    const earliestAllowed = new Date(Date.now() - ORDER_SYNC_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
    const effectiveFromDate = fromDate < earliestAllowed ? earliestAllowed : fromDate;
    if (fromDate < earliestAllowed) {
        console.warn(`getMyEbayOrdersDates clamped fromDate ${fromDate.toISOString()} to ${earliestAllowed.toISOString()} (Fulfillment API two-year limit)`);
    }

    try {
        const rawOrders: FulfillmentOrder[] = [];
        let offset = 0;
        let hasMore = true;
        while (hasMore) {
            const page = await fetchFulfillmentOrdersPage(locals, effectiveFromDate, toDate, 200, offset);
            if (!page.ok) return { status: page.status, message: page.message };
            rawOrders.push(...page.orders);
            offset += page.orders.length;
            hasMore = page.hasMore;
        }

        const orders = rawOrders.map(toSoldOrderView);
        if (orders.length === 0) {
            console.log('No orders found in the response.');
            return { status: 200, data: {} };
        }

        const jsonData = {
            GetOrdersResponse: {
                OrderArray: { Order: orders }
            }
        };

        // Parallelize the calls to getMyEbayItem for each order item as they are slow!
        // Step 1: Create an array of Promises
        const itemPromises = orders.map((item: any) => {
            const itemId = getItemIdFromTransaction(item.TransactionArray?.Transaction);
            if (!itemId) {
                console.error('Invalid order item structure, missing TransactionArray.Transaction.Item.ItemID:', JSON.stringify(item));
                return Promise.resolve({ status: 500, message: 'Invalid order item structure' });
            }
            // console.log(`getMyEbayOrdersDates itemId: ${itemId}`);
            return getMyEbayItem(locals, itemId, ["PictureDetails", "ListingDetails", "Title"]);
        });

        // Step 2: Await all promises in parallel
        const itemResults = await Promise.all(itemPromises);

        const userId = locals?.session?.userId || '';

        // Step 3: Map results back to orders
        await Promise.all(orders.map(async (item: any, index: number) => {
            const itemData = itemResults[index];

            if ('data' in itemData && itemData.status === 200 && itemData.data.GetItemResponse?.Item) {
                const ebayItem = itemData.data.GetItemResponse.Item;
                const itemId = getItemIdFromTransaction(item.TransactionArray?.Transaction);
                if (!itemId) return;

                const txns = item.TransactionArray.Transaction;
                const txnArr = Array.isArray(txns) ? txns : [txns];
                const txn = txnArr[0];
                const pictures = ebayItem.PictureDetails?.PictureURL;
                const picture = Array.isArray(pictures) ? pictures[0] : pictures;

                const metaData: MetaDataModel = {
                    ...(ebayItem.Title ? { title: String(ebayItem.Title) } : {}),
                    ...(picture ? { pictureURL: String(picture) } : {}),
                    soldTime: getOrderSoldTime(item, txn) ?? ebayItem.ListingDetails?.EndTime,
                    listedTime: ebayItem.ListingDetails?.StartTime,
                    soldPrice: txn?.TransactionPrice
                };

                // Upsert into the metadata table
                const result = await updateEbayMetadata(userId, itemId, metaData, true);
                if (result !== StatusCodes.OK) throw new Error(`Failed to save eBay order item ${itemId}`);
            }
        }));

        // Parallelize the calls to getTransactions for each order item as they are slow!
        // This contains details about the transaction including fees
        // Step 1: Create an array of Promises
        const transactionPromises = orders.map((item: any) => {
            const orderId = item.OrderID;
            return getTransactions(locals, orderId);
        });

        // Step 2: Await all promises in parallel
        const transactionResults = await Promise.all(transactionPromises);

        // Step 3: Map results back to orders
        await Promise.all(orders.map(async (item: any, index: number) => {
            const itemData = transactionResults[index];

            if ('data' in itemData && itemData.status === 200 && itemData.data?.transactions) {

                // Find out how much to buy the shipping label for this order
                const shippingLabel = itemData.data?.transactions.filter((transaction: { transactionType: string; }) => {
                    return transaction.transactionType === "SHIPPING_LABEL";
                });

                let sellerShippingLabelCost: number = 0;
                if (shippingLabel.length > 0) {
                    sellerShippingLabelCost = shippingLabel[0].amount.value;
                }

                // Calculate the final shipping cost
                let buyerShippingCost = 0;
                if (item.IsMultiLegShipping) {
                    buyerShippingCost = parseFloat(item.MultiLegShippingDetails.SellerShipmentToLogisticsProvider.ShippingServiceDetails.TotalShippingCost || '0');
                } else {
                    const txns = item.TransactionArray?.Transaction;
                    const txnArr = Array.isArray(txns) ? txns : [txns];
                    buyerShippingCost = parseFloat(txnArr[0]?.ActualShippingCost || '0');
                }

                // Find put the add free price
                const nonSaleCharge = itemData.data?.transactions.filter((transaction: any) => {
                    return transaction.transactionType === "NON_SALE_CHARGE" && transaction.feeType === "AD_FEE";
                });

                let addFeeGeneral: number = 0;
                if (nonSaleCharge.length > 0) {
                    addFeeGeneral = nonSaleCharge[0].amount.value;
                }

                const itemId = getItemIdFromTransaction(item.TransactionArray?.Transaction);
                if (!itemId) return;

                // Build transaction ledger from finance data
                const transactionLedger = asArray<any>(item.TransactionArray?.Transaction).length === 1
                    ? buildTransactionLedger(itemData.data?.transactions, item.OrderID)
                    : undefined;

                const metaData: MetaDataModel = {
                    shippingLabelCost: sellerShippingLabelCost,
                    addFeeGeneral: addFeeGeneral,
                    finalShippingCost: parseFloat((buyerShippingCost - sellerShippingLabelCost).toFixed(2)),
                    ...(transactionLedger && { transactionLedger })
                };

                // SALE totalFeeAmount includes payment processing fees
                const saleTransaction = itemData.data.transactions.find((t: any) => t.transactionType === 'SALE');
                if (saleTransaction?.totalFeeAmount) {
                    metaData.feePrice = toNumber(saleTransaction.totalFeeAmount.value);
                }

                // Upsert into the metadata table
                const result = await updateEbayMetadata(userId, itemId, metaData, true);
                if (result !== StatusCodes.OK) throw new Error(`Failed to save eBay order finances for item ${itemId}`);
            }
        }));

        return {
            status: 200,
            data: jsonData
        };
    } catch (error) {
        console.error('Error getMyEbayOrdersDates:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

export async function getMyEbayItem(locals: App.Locals, ItemID: string, OutputSelector: string[]): Promise<{ status: number; data: any; } | { status: number; message: string; transportError?: true; }> {
    // console.log(`getMyEbayItem called, using access token: ${locals.ebayAccessToken} and ItemID: ${ItemID}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetItem',
    };

    // console.log('getMyEbayItem headers:', JSON.stringify(headers));

    // Construct the OutputSelector string
    let outputSelectorString = '';
    for (let i = 0; i < OutputSelector.length; i++) {
        outputSelectorString += `<OutputSelector>${OutputSelector[i]}</OutputSelector>`;
    }

    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <ItemID>${ItemID}</ItemID>
        <IncludeItemSpecifics>true</IncludeItemSpecifics>
        <DetailLevel>ReturnAll</DetailLevel>
        ${outputSelectorString}
    </GetItemRequest>`;

    // console.log('getMyEbayItem xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
            // console.log(`getMyEbayItem data: ${JSON.stringify(jsonData)}`);
            // console.log(`getMyEbayItem response.status: ${JSON.stringify(response.status)}`);

            // Update: Store sold items in the database
            // See if any sold items were returned
            if (!jsonData.GetItemResponse?.Item) {
                console.log('No items found in the response.');
                return {
                    status: response.status,
                    data: jsonData
                };
            }

            // for (const item of jsonData.GetMyeBaySellingResponse.SoldList.ItemArray.Item) {
            //     const itemId = item.ItemID;
            //     const startDate = new Date(item.ListingDetails.StartTime);

            //     const status = await insertSoldEbayItems(itemId, startDate);
            //     if (status !== StatusCodes.OK) {
            //         console.error(`Failed to insert sold eBay item for itemId:${itemId}`);
            //         return {
            //             status: 500,
            //             data: {}
            //         };
            //     }

            //     // Gather the metadata for the item and combine it into the returned JSON
            //     const metadata = await getEbayMetadata(itemId);

            //     if (metadata === StatusCodes) {
            //         // Do nothing here, just a type guard
            //     }
            //     else {
            //         // Must have gotten metadata back so combine the data into the item
            //         item.Metadata = metadata;
            //     }
            // }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            // console.log(`getMyEbayItem data: ${JSON.stringify(data)}`);
            // console.log(`getMyEbayItem response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: data
            };
        }
    } catch (error) {
        console.error('Error getMyEbayItem:', error);
        return {
            status: 500,
            message: error instanceof Error ? error.message : String(error),
            transportError: true
        };
    }
}

export async function getMyEbaySellerList(locals: App.Locals, page: number): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    // console.log(`getMyEbaySellerList called, using access token: ${locals.ebayAccessToken} and ItemID: ${ItemID}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetSellerList',
    };

    // console.log('getMyEbaySellerList headers:', JSON.stringify(headers));

    const nowDate = new Date();
    const pastDate = new Date(nowDate.getTime() - (120 * 24 * 60 * 60 * 1000)); // 120 days ago

    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetSellerListRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <GranularityLevel>Fine</GranularityLevel>
        <EndTimeFrom>${pastDate.toISOString()}</EndTimeFrom>
        <EndTimeTo>${nowDate.toISOString()}</EndTimeTo>
        <Sort>1</Sort>
        <Pagination>
            <EntriesPerPage>20</EntriesPerPage>
            <PageNumber>${page}</PageNumber>
        </Pagination>
    </GetSellerListRequest>`;

    console.log('getMyEbayItem xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
                // console.log(`getMyEbayItem data: ${JSON.stringify(jsonData)}`);
                // console.log(`getMyEbayItem response.status: ${JSON.stringify(response.status)}`);

            if (!jsonData.GetSellerListResponse?.ItemArray?.Item) {
                console.log('No items found in the response.');
                return {
                    status: response.status,
                    data: {}
                };
            }

            // for (const item of jsonData.GetMyeBaySellingResponse.SoldList.ItemArray.Item) {
            //     const itemId = item.ItemID;
            //     const startDate = new Date(item.ListingDetails.StartTime);

            //     const status = await insertSoldEbayItems(itemId, startDate);
            //     if (status !== StatusCodes.OK) {
            //         console.error(`Failed to insert sold eBay item for itemId:${itemId}`);
            //         return {
            //             status: 500,
            //             data: {}
            //         };
            //     }

            //     // Gather the metadata for the item and combine it into the returned JSON
            //     const metadata = await getEbayMetadata(itemId);

            //     if (metadata === StatusCodes) {
            //         // Do nothing here, just a type guard
            //     }
            //     else {
            //         // Must have gotten metadata back so combine the data into the item
            //         item.Metadata = metadata;
            //     }
            // }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            // console.log(`getMyEbayItem data: ${JSON.stringify(data)}`);
            // console.log(`getMyEbayItem response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: JSON.stringify(data)
            };
        }
    } catch (error) {
        console.error('Error getMyEbayItem:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

export async function getMyEbayOrderTransactions(locals: App.Locals, ItemID: string): Promise<{ status: number; data: any; } | { status: number; message: string; }> {
    // console.log(`getMyEbayOrderTransactions called, using access token: ${locals.ebayAccessToken} and ItemID: ${ItemID}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetItemTransactions',
    };

    // console.log('getMyEbayOrderTransactions headers:', JSON.stringify(headers));

    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetItemTransactionsRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <ItemID>${ItemID}</ItemID>
        <IncludeFinalValueFee>true</IncludeFinalValueFee>
    </GetItemTransactionsRequest>`;
        // <OutputSelector>FinalValueFee</OutputSelector>

    // console.log('getMyEbayOrderTransactions xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
            console.log(`getMyEbayOrderTransactions data: ${JSON.stringify(jsonData)}`);
            console.log(`getMyEbayOrderTransactions response.status: ${JSON.stringify(response.status)}`);

            if (!jsonData.GetItemTransactionsResponse?.TransactionArray?.Transaction) {
                console.log('No items found in the response.');
                return {
                    status: response.status,
                    data: {}
                };
            }

            // for (const item of jsonData.GetMyeBaySellingResponse.SoldList.ItemArray.Item) {
            //     const itemId = item.ItemID;
            //     const startDate = new Date(item.ListingDetails.StartTime);

            //     const status = await insertSoldEbayItems(itemId, startDate);
            //     if (status !== StatusCodes.OK) {
            //         console.error(`Failed to insert sold eBay item for itemId:${itemId}`);
            //         return {
            //             status: 500,
            //             data: {}
            //         };
            //     }

            //     // Gather the metadata for the item and combine it into the returned JSON
            //     const metadata = await getEbayMetadata(itemId);

            //     if (metadata === StatusCodes) {
            //         // Do nothing here, just a type guard
            //     }
            //     else {
            //         // Must have gotten metadata back so combine the data into the item
            //         item.Metadata = metadata;
            //     }
            // }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            // console.log(`getMyEbayItem data: ${JSON.stringify(data)}`);
            // console.log(`getMyEbayItem response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: JSON.stringify(data)
            };
        }
    } catch (error) {
        console.error('Error getMyEbayItem:', error);
        return {
            status: 500,
            data: {}
        };
    }
}

export function mapGetItemToAddItem(source: any) {
    const item: any = {};

    // Core
    item.Title = source.Title;
    item.Description = source.Description;

    item.AutoPay = source.AutoPay;
    item.BuyerResponsibleForShipping =
        source.BuyerResponsibleForShipping;

    item.ConditionID = source.ConditionID;

    if (source.ConditionDescription) {
        item.ConditionDescription =
            source.ConditionDescription;
    }

    item.Country = source.Country;
    item.Currency = source.Currency;

    item.DispatchTimeMax =
        source.DispatchTimeMax;

    item.ListingDuration =
        source.ListingDuration;

    item.ListingType =
        source.ListingType;

    item.Location =
        source.Location;

    item.PostalCode =
        source.PostalCode;

    item.PrivateListing =
        source.PrivateListing;

    item.Quantity =
        source.Quantity;

    item.Site =
        source.Site;

    item.StartPrice =
        source.StartPrice;

    // Category

    if (source.PrimaryCategory) {
        item.PrimaryCategory = {
            CategoryID:
                source.PrimaryCategory.CategoryID
        };
    }

    if (source.SecondaryCategory) {
        item.SecondaryCategory = {
            CategoryID:
                source.SecondaryCategory.CategoryID
        };
    }

    // Best Offer

    if (source.BestOfferDetails) {
        item.BestOfferDetails = {
            BestOfferEnabled:
                source.BestOfferDetails.BestOfferEnabled
        };
    }

    // Product Details

    if (source.ProductListingDetails) {
        item.ProductListingDetails = {
            ...source.ProductListingDetails
        };
    }

    // Store Categories

    if (source.Storefront) {
        item.Storefront = {
            ...source.Storefront
        };
    }

    // Seller Profiles (VERY IMPORTANT)

    if (source.SellerProfiles) {
        item.SellerProfiles = {
            ...source.SellerProfiles
        };
    }

    // Return Policy

    if (source.ReturnPolicy) {
        item.ReturnPolicy = {
            ...source.ReturnPolicy
        };
    }

    // Shipping

    if (source.ShippingDetails) {
        item.ShippingDetails = {
            ...source.ShippingDetails
        };
    }

    if (source.ShippingPackageDetails) {
        item.ShippingPackageDetails = {
            ...source.ShippingPackageDetails
        };
    }

    if (source.ShipToLocations) {
        item.ShipToLocations =
            source.ShipToLocations;
    }

    // Pictures

    if (source.PictureDetails) {
        item.PictureDetails = {
            GalleryType:
                source.PictureDetails.GalleryType,
            PictureURL:
                source.PictureDetails.PictureURL
        };
    }

    // Item Specifics

    if (
        source.ItemSpecifics &&
        source.ItemSpecifics.NameValueList
    ) {
        item.ItemSpecifics = {
            NameValueList:
                source.ItemSpecifics.NameValueList
        };
    }

    // Compatibility

    if (source.ItemCompatibilityList) {
        item.ItemCompatibilityList =
            source.ItemCompatibilityList;
    }

    // SKU

    if (source.SKU) {
        item.SKU = source.SKU;
    }

    // Subtitle

    if (source.SubTitle) {
        item.SubTitle =
            source.SubTitle;
    }

    // Payment Methods (legacy)

    if (source.PaymentMethods) {
        item.PaymentMethods =
            Array.isArray(source.PaymentMethods)
                ? source.PaymentMethods
                : [source.PaymentMethods];
    }

    if (source.PayPalEmailAddress) {
        item.PayPalEmailAddress =
            source.PayPalEmailAddress;
    }

    // Listing Details

    if (source.ListingDetails) {

        const listingDetails: any = {};

        if (
            source.ListingDetails
                .BestOfferAutoAcceptPrice
        ) {
            listingDetails
                .BestOfferAutoAcceptPrice =
                source.ListingDetails
                    .BestOfferAutoAcceptPrice;
        }

        if (
            source.ListingDetails
                .MinimumBestOfferPrice
        ) {
            listingDetails
                .MinimumBestOfferPrice =
                source.ListingDetails
                    .MinimumBestOfferPrice;
        }

        if (
            Object.keys(listingDetails)
                .length > 0
        ) {
            item.ListingDetails =
                listingDetails;
        }
    }

    // Quantity Restrictions

    if (
        source.QuantityRestrictionPerBuyer
    ) {
        item.QuantityRestrictionPerBuyer =
            source.QuantityRestrictionPerBuyer;
    }

    // VAT

    if (source.VATDetails) {
        item.VATDetails = {
            ...source.VATDetails
        };
    }

    // Charity

    if (source.Charity) {
        item.Charity = {
            ...source.Charity
        };
    }

    // Regulatory

    if (source.Regulatory) {
        item.Regulatory = {
            ...source.Regulatory
        };
    }

    // Video

    if (source.VideoDetails) {
        item.VideoDetails = {
            ...source.VideoDetails
        };
    }

    // Vehicle Listings

    if (source.VIN) {
        item.VIN = source.VIN;
    }

    if (source.VRM) {
        item.VRM = source.VRM;
    }

    // Variations

    if (source.Variations) {
        item.Variations = {
            ...source.Variations
        };
    }

    return item;
}

// fast-xml-parser returns a lone child element as an object, not an array
function toArray<T>(value: T | T[] | undefined | null): T[] {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value : [value];
}

function buildCategory(name: string, category: any): string {

    if (!category?.CategoryID) {
        return '';
    }

    return `<${name}><CategoryID>${category.CategoryID}</CategoryID></${name}>`;
}

function buildProductListingDetails(details: any): string {

    if (!details) {
        return '';
    }

    const brand = details.BrandMPN?.Brand;
    const mpn = details.BrandMPN?.MPN;
    const brandMpn = brand && mpn
        ? `<BrandMPN>${xmlNode('Brand', brand)}${xmlNode('MPN', mpn)}</BrandMPN>`
        : '';

    return `
<ProductListingDetails>
    ${brandMpn}
    ${xmlNode('UPC', details.UPC)}
    ${xmlNode('EAN', details.EAN)}
    ${xmlNode('ISBN', details.ISBN)}
</ProductListingDetails>`;
}

function buildPictureDetails(pictureDetails: any): string {

    if (!pictureDetails) {
        return '';
    }

    const urls = toArray<string>(pictureDetails.PictureURL);

    return `
<PictureDetails>
    ${xmlNode('GalleryType',pictureDetails.GalleryType)}
    ${urls
        .map(
            (url: string) =>
                `<PictureURL>${escapeXml(url)}</PictureURL>`
        ).join('')}
</PictureDetails>`;
}

function buildItemSpecifics(itemSpecifics: any): string {

    const specifics = toArray<any>(itemSpecifics?.NameValueList);

    if (!specifics.length) {
        return '';
    }

    return `
<ItemSpecifics>
    ${specifics.map((specific: any) => {
        const values = Array.isArray(specific.Value) ? specific.Value : [specific.Value];

        return `
    <NameValueList>
        <Name>${escapeXml(specific.Name)}</Name>
        ${values
            .map(
                (value: string) =>
                    `<Value>${escapeXml(value)}</Value>`
            ).join('')}
    </NameValueList>`;
    }).join('')}
</ItemSpecifics>`;
}

function buildReturnPolicy(policy: any): string {

    if (!policy) {
        return '';
    }

    return `
<ReturnPolicy>
    ${xmlNode('RefundOption', policy.RefundOption)}
    ${xmlNode('ReturnsAcceptedOption', policy.ReturnsAcceptedOption)}
    ${xmlNode('ReturnsWithinOption', policy.ReturnsWithinOption)}
    ${xmlNode('ShippingCostPaidByOption', policy.ShippingCostPaidByOption)}
    ${xmlNode('InternationalRefundOption', policy.InternationalRefundOption)}
    ${xmlNode('InternationalReturnsAcceptedOption', policy.InternationalReturnsAcceptedOption)}
    ${xmlNode('InternationalReturnsWithinOption', policy.InternationalReturnsWithinOption)}
    ${xmlNode('InternationalShippingCostPaidByOption', policy.InternationalShippingCostPaidByOption)}
</ReturnPolicy>`;
}

function buildShippingDetails(shipping: any, currency = 'USD'): string {

    if (!shipping) {
        return '';
    }

    return `
<ShippingDetails>
    ${xmlNode('ShippingType', shipping.ShippingType)}
    ${xmlNode('GlobalShipping', shipping.GlobalShipping)}
    ${xmlNode('PromotionalShippingDiscount', shipping.PromotionalShippingDiscount)}

    ${toArray<any>(shipping.ShippingServiceOptions)
            .map(
                (service: any) => `
<ShippingServiceOptions>
    ${xmlNode('ShippingService', service.ShippingService)}
    ${xmlNode('ShippingServicePriority', service.ShippingServicePriority)}
    ${xmlNode('FreeShipping', service.FreeShipping)}
    ${xmlAmountNode('ShippingServiceCost', service.ShippingServiceCost, currency)}
    ${xmlAmountNode('ShippingServiceAdditionalCost', service.ShippingServiceAdditionalCost, currency)}
</ShippingServiceOptions>`).join('') || ''
    }
    ${toArray<any>(shipping.InternationalShippingServiceOption)
        .map(
            (service: any) => `
<InternationalShippingServiceOption>
    ${xmlNode('ShippingService', service.ShippingService)}
    ${xmlNode('ShippingServicePriority', service.ShippingServicePriority)}
    ${xmlAmountNode('ShippingServiceCost', service.ShippingServiceCost, currency)}
</InternationalShippingServiceOption>`).join('') || ''
    }
</ShippingDetails>`;
}

function buildShippingPackageDetails(details: any): string {

    if (!details) {
        return '';
    }

    return `
<ShippingPackageDetails>
    ${xmlNode('PackageDepth', details.PackageDepth)}
    ${xmlNode('PackageLength', details.PackageLength)}
    ${xmlNode('PackageWidth', details.PackageWidth)}
    ${xmlNode('ShippingIrregular', details.ShippingIrregular)}
    ${xmlNode('ShippingPackage', details.ShippingPackage)}
    ${xmlNode('WeightMajor', details.WeightMajor)}
    ${xmlNode('WeightMinor', details.WeightMinor)}
</ShippingPackageDetails>`;
}

function buildSellerProfiles(profiles: any): string {

    if (!profiles) {
        return '';
    }

    return `
<SellerProfiles>
    ${
        profiles.SellerPaymentProfile? `
<SellerPaymentProfile>
    ${xmlNode('PaymentProfileID', profiles.SellerPaymentProfile.PaymentProfileID)}
</SellerPaymentProfile>
`
        : ''
    }
    ${
        profiles.SellerReturnProfile? `
<SellerReturnProfile>
    ${xmlNode('ReturnProfileID', profiles.SellerReturnProfile.ReturnProfileID)}
</SellerReturnProfile>
`
            : ''
    }
    ${
        profiles.SellerShippingProfile? `
<SellerShippingProfile>
    ${xmlNode('ShippingProfileID', profiles.SellerShippingProfile.ShippingProfileID)}
</SellerShippingProfile>
`
            : ''
    }
</SellerProfiles>`;
}

export function buildAddItemXml(ebayAuthToken: string, item: any): string {

    const currency =
        item.Currency || 'USD';

    return `<?xml version="1.0" encoding="utf-8"?>
<AddItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">

    <RequesterCredentials>
        <eBayAuthToken>${escapeXml(ebayAuthToken)}</eBayAuthToken>
    </RequesterCredentials>
    <ErrorLanguage>en_US</ErrorLanguage>
    <WarningLevel>High</WarningLevel>
    <Item>
        ${xmlNode('Title', item.Title)}
        ${xmlNode('Description', item.Description)}
        ${xmlNode('AutoPay', item.AutoPay)}
        ${xmlNode('ConditionID', item.ConditionID)}
        ${xmlNode('ConditionDescription', item.ConditionDescription)}
        ${xmlNode('Country', item.Country)}
        ${xmlNode('Currency', currency)}
        ${xmlNode('DispatchTimeMax', item.DispatchTimeMax)}
        ${xmlNode('ListingDuration', item.ListingDuration)}
        ${xmlNode('ListingType', item.ListingType)}
        ${xmlNode('Location', item.Location)}
        ${xmlNode('PostalCode', item.PostalCode)}
        ${xmlNode('PrivateListing', item.PrivateListing)}
        ${xmlNode('Quantity',item.Quantity)}
        ${xmlNode('Site', item.Site)}
        ${xmlAmountNode('StartPrice', item.StartPrice, currency)}
        ${xmlNode('SKU', item.SKU)}
        ${xmlNode('SubTitle', item.SubTitle)}
        ${buildCategory('PrimaryCategory', item.PrimaryCategory)}
        ${buildCategory('SecondaryCategory', item.SecondaryCategory)}
        ${item.BestOfferDetails?.BestOfferEnabled? `<BestOfferDetails><BestOfferEnabled>true</BestOfferEnabled></BestOfferDetails>` : ''}
        ${buildProductListingDetails(item.ProductListingDetails)}
        ${buildPictureDetails(item.PictureDetails)}
        ${buildItemSpecifics(item.ItemSpecifics)}
        ${buildReturnPolicy(item.ReturnPolicy)}
        ${buildShippingDetails(item.ShippingDetails, currency)}
        ${buildShippingPackageDetails(item.ShippingPackageDetails)}
        ${buildSellerProfiles(item.SellerProfiles)}
    </Item>
</AddItemRequest>`;
}

export async function addEbayItem(locals: App.Locals, xmlBody: any): Promise<{ status: number; data: any; } | { status: number; message: string; transportError?: true; }> {
    console.log(`addEbayItem: called, using access token: ${locals.ebayAccessToken}`);

    console.log('addEbayItem: AddItem XML:', xmlBody);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'AddItem',
    };

    console.log('ebayUtils: addEbayItem headers:', JSON.stringify(headers));
    
    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
            console.log(`addEbayItem: AddItem data: ${JSON.stringify(jsonData)}`);
            // console.log(`getMyEbayItem response.status: ${JSON.stringify(response.status)}`);

            if (!jsonData.AddItemResponse?.Ack) {
                console.log('No items found in the response.');
                return {
                    status: response.status,
                    data: jsonData
                };
            }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            console.log(`ebayUtils: addEbayItem data: ${JSON.stringify(data)}`);
            // console.log(`ebayUtils: addEbayItem response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: data
            };
        }
    } catch (error) {
        console.error('Error addEbayItem:', error);
        return {
            status: 500,
            message: error instanceof Error ? error.message : String(error),
            transportError: true
        };
    }


    return {
        status: 200,
        data: { xmlBody }
    };
}

export async function delistEbayItem(locals: App.Locals, itemId: string): Promise<{ status: number; data: any; } | { status: number; message: string; transportError?: true; }> {
    console.log(`ebayUtils: delistEbayItem called, using access token: ${locals.ebayAccessToken}, ItemId: ${itemId}`);

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'EndItem',
    };

    console.log('ebayUtils: delistEbayItem headers:', JSON.stringify(headers));

    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <EndItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
        <ItemID>${itemId}</ItemID>
        <EndingReason>Incorrect</EndingReason>
    </EndItemRequest>`;

    console.log('ebayUtils: delistEbayItem xmlBody:', xmlBody);

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);
            console.log(`ebayUtils: delistEbayItem data: ${JSON.stringify(jsonData)}`);
            // console.log(`getMyEbayItem response.status: ${JSON.stringify(response.status)}`);

            if (!jsonData.EndItemResponse?.Ack) {
                console.log('No items found in the response.');
                return {
                    status: response.status,
                    data: jsonData
                };
            }

            return {
                status: response.status,
                data: jsonData
            };
        } else {
            console.log(`ebayUtils: delistEbayItem data: ${JSON.stringify(data)}`);
            // console.log(`ebayUtils: delistEbayItem response.status: ${JSON.stringify(response.status)}`);

            return {
                status: response.status,
                message: data
            };
        }
    } catch (error) {
        console.error('Error delistEbayItem:', error);
        return {
            status: 500,
            message: error instanceof Error ? error.message : String(error),
            transportError: true
        };
    }
}

export type RelistDiscountOptions = {
    maxPercent: number;
    basePrice?: number | null;
    lastPrice?: number | null;
};

function describeRelistEbayFailure(
    operation: 'GetItem' | 'AddItem' | 'EndItem',
    result: { status: number; data: any } | { status: number; message: string; transportError?: true }
): string {
    if ('message' in result && result.transportError) {
        return `${operation} request failed: ${result.message}`;
    }
    const response = 'data' in result ? result.data?.[`${operation}Response`] : undefined;
    const details = 'message' in result
        ? result.message
        : JSON.stringify({ Ack: response?.Ack, Errors: response?.Errors });
    return `${operation} failed (HTTP ${result.status}): ${details && details !== '{}' ? details : 'no error details returned'}`;
}

// `discountPercent` is a whole-number discount (0 = unchanged price); with `discount` it is applied to the live price but never below the floor.
// End the prior listing before creating a replacement and moving its database references.
export async function relistEbayItemsWithPriceChange(locals: App.Locals, itemId: string, discountPercent: number, discount?: RelistDiscountOptions): Promise<{ status: number; data: any; } | { status: number; message: string; requiresManualReview?: true; }> {
    console.log(`ebayUtils: relistEbayItemsWithPriceChange called, using access token: ${locals.ebayAccessToken}, ItemId: ${itemId}, DiscountPercent: ${discountPercent}`);

    // Reject invalid caller settings before making any eBay requests.
    if (!Number.isInteger(discountPercent) || discountPercent < 0 || discountPercent > MAX_DISCOUNT_PERCENT) {
        return {
            status: 400,
            message: `Invalid discount, must be a whole number from 0 to ${MAX_DISCOUNT_PERCENT}`
        };
    }

    if (discount) {
        const validation = validateRelistDiscount(discountPercent, discount.maxPercent);
        if (!validation.valid) {
            return { status: 400, message: validation.message };
        }
    }

    // Fetch the live listing first so its current details and price are the basis for the replacement.
    const itemData = await getMyEbayItem(locals, itemId, []);

    if (!('data' in itemData) || itemData.status !== 200 || !itemData.data.GetItemResponse?.Item) {
        console.error('Failed to fetch item details from eBay API');
        return {
            status: 400,
            message: describeRelistEbayFailure('GetItem', itemData)
        };
    }

    const ebayItem = itemData.data.GetItemResponse.Item;
    console.log(`relistEbayItemsWithPriceChange: ebayItem=${JSON.stringify(ebayItem)}`);

    const currentPrice = Number(ebayItem.SellingStatus.CurrentPrice);
    console.log(`relistEbayItemsWithPriceChange: currentPrice=${currentPrice}`);
    if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
        return {
            status: 400,
            message: 'Invalid current price returned from eBay API'
        };
    }

    let newPrice = currentPrice;
    let basePrice: number | undefined;
    // Apply the configured step discount while respecting the saved base-price floor.
    if (discount) {
        // A live price that differs from the one we last set was edited by hand, so the floor restarts from it.
        const priceEdited = discount.lastPrice == null || Math.abs(currentPrice - discount.lastPrice) >= 0.005;
        basePrice = discount.basePrice == null || priceEdited ? currentPrice : discount.basePrice;
        newPrice = nextDiscountPrice(currentPrice, basePrice, discountPercent, discount.maxPercent);
    } else if (discountPercent > 0) {
        newPrice = nextDiscountPrice(currentPrice, currentPrice, discountPercent, MAX_DISCOUNT_PERCENT);
    }
    console.log(`relistEbayItemsWithPriceChange: newPrice=${newPrice} basePrice=${basePrice}`);

    // Convert the fetched eBay listing to an AddItem payload and apply the chosen price.
    const clonedItem = mapGetItemToAddItem(ebayItem);

    clonedItem.StartPrice = newPrice;

    const addItemRequest = buildAddItemXml(locals.ebayAccessToken as string, clonedItem);
    console.log(`relistEbayItemsWithPriceChange: addItemRequest=${JSON.stringify(addItemRequest)}`);

    const delistResult = await delistEbayItem(locals, itemId);
    const delistAck = 'data' in delistResult ? delistResult.data?.EndItemResponse?.Ack : undefined;
    if (delistResult.status !== 200 || !['Success', 'Warning'].includes(delistAck)) {
        return { status: 400, message: describeRelistEbayFailure('EndItem', delistResult) };
    }

    const addItemResult = await addEbayItem(locals, addItemRequest);

    if (addItemResult.status !== 200 || !('data' in addItemResult)) {
        console.error('Failed to add item to eBay API');
        return {
            status: 400,
            message: `Original listing ${itemId} was ended; replacement was not confirmed. Check eBay before retrying. ${describeRelistEbayFailure('AddItem', addItemResult)}`,
            requiresManualReview: true
        };
    }

    const addItemResponse = addItemResult.data?.AddItemResponse;
    const newItemId = addItemResponse?.ItemID ? String(addItemResponse.ItemID) : '';
    if (!['Success', 'Warning'].includes(addItemResponse?.Ack) || !newItemId) {
        console.error(`relistEbayItemsWithPriceChange: AddItem failed, Ack=${addItemResponse?.Ack} Errors=${JSON.stringify(addItemResponse?.Errors)}`);
        return {
            status: 400,
            message: `Original listing ${itemId} was ended; replacement was not confirmed. Check eBay before retrying. ${describeRelistEbayFailure('AddItem', addItemResult)}`,
            requiresManualReview: true
        };
    }
    const startTime = addItemResponse.StartTime ? new Date(addItemResponse.StartTime) : undefined;

    // Move database records to the newly created listing.
    let replaceStatus = await replaceEbayItemId(locals.session?.userId as string, itemId, newItemId, startTime, newPrice);
    if (replaceStatus !== StatusCodes.OK) {
        console.error(`relistEbayItemsWithPriceChange: failed to replace itemId ${itemId} with ${newItemId}, retrying once`);
        replaceStatus = await replaceEbayItemId(locals.session?.userId as string, itemId, newItemId, startTime, newPrice);
    }
    const idSwapped = replaceStatus === StatusCodes.OK;
    if (!idSwapped) {
        console.error(`relistEbayItemsWithPriceChange: itemId swap ${itemId} -> ${newItemId} failed after retry`);
    }

    console.log(`relistEbayItemsWithPriceChange: addItemResult=${JSON.stringify(addItemResult)}`);

    return {
        status: 200,
        data: { newItemId, startTime, oldListingEnded: true, idSwapped, newPrice, basePrice }
    };
}

export async function getUser(locals: App.Locals): Promise<Result<string>> {
    console.log('getUser called');

    const headers = {
        'Content-Type': 'text/xml',
        'Connection': 'Keep-Alive',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '1423',
        'X-EBAY-API-DEV-NAME': env.EBAY_DEV_ID || '',
        'X-EBAY-API-SITEID': '0',
        'X-EBAY-API-CALL-NAME': 'GetUser',
    };

    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
    <GetUserRequest xmlns="urn:ebay:apis:eBLBaseComponents">
        <RequesterCredentials>
            <eBayAuthToken>${locals.ebayAccessToken}</eBayAuthToken>
        </RequesterCredentials>
    </GetUserRequest>`;

    try {
        const response = await fetch(env.EBAY_TRADING_API_ENDPOINT, {
            method: 'POST',
            headers: headers,
            body: xmlBody
        });

        const data = await response.text();

        if (response.ok) {
            // Initialize the parser
            const parser = new XMLParser();
            const jsonData = parser.parse(data);

            console.log(`getUser response status: ${response.status}`);

            // Extract UserID from the response
            const userId = jsonData.GetUserResponse?.User?.UserID;

            if (!userId) {
                console.error('UserID not found in eBay GetUser response');
                return {
                    status: 'error',
                    message: 'UserID not found in eBay response'
                };
            }

            console.log(`getUser retrieved UserID: ${userId}`);

            return {
                status: 'success',
                data: userId
            };
        } else {
            console.error(`getUser error response: ${response.status} - ${data}`);
            return {
                status: 'error',
                message: `eBay API error: ${response.status}`
            };
        }
    } catch (error) {
        console.error('Error getUser:', error);
        return {
            status: 'error',
            message: `Error retrieving user: ${error}`
        };
    }
}
