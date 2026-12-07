import { StatusCodes, updateEbayToken } from '$lib/server/DatabaseUtils';
import { getTokensFromEbayResponse } from '$lib/server/ebayUtils.js';

export async function GET({ locals, url, cookies }) {
    console.log('eBay Auth Success Callback received');

    const userId = locals?.session?.userId;
    
    if (!userId) {
        console.error('eBay Auth Success Callback: No userId in session!');
        return new Response('Session lost. Please log in again and try the eBay authorization again.', {
            status: 401,
            headers: { 'Content-Type': 'text/html' }
        });
    }

    const expectedState = cookies.get('ebay_oauth_state');
    const returnTo = cookies.get('ebay_oauth_return_to');
    const receivedState = url.searchParams.get('state');
    cookies.delete('ebay_oauth_state', { path: '/auth/ebay-auth-success-callback' });
    cookies.delete('ebay_oauth_return_to', { path: '/auth/ebay-auth-success-callback' });

    if (expectedState && receivedState !== expectedState) {
        return new Response('Invalid eBay authorization state. Please try again.', {
            status: 400,
            headers: { 'Content-Type': 'text/html' }
        });
    }

    const result = await getTokensFromEbayResponse(locals, url);

    if (result.status !== 'success') {
        console.error(`eBay Auth Success Callback: Token fetch failed - ${result.message}`);
        return new Response(`Failed to get tokens from eBay: ${result.message}`, {
            status: 500,
            headers: { 'Content-Type': 'text/html' }
        });
    }

    if (typeof result.data.access_token !== 'string' || !result.data.access_token ||
        typeof result.data.refresh_token !== 'string' || !result.data.refresh_token ||
        typeof result.data.expires_in !== 'number' || !Number.isFinite(result.data.expires_in) || result.data.expires_in <= 0) {
        console.error('eBay Auth Success Callback: Incomplete token response');
        return new Response('Incomplete token response from eBay.', { status: 502 });
    }

    console.log(`eBay Auth Success Callback userId: ${userId}`);
    console.log(`eBay Auth Success Callback expires_in: ${result.data.expires_in}`);

    // Update eBay token in the database
    const updatedStatus = await updateEbayToken({
        userId,
        accessToken: result.data.access_token,
        refreshToken: result.data.refresh_token,
        expiresIn: result.data.expires_in,
        reauthorizationRequired: false
    });

    console.log(`eBay Auth Success Callback updateEbayToken status: ${updatedStatus}`);

    if (updatedStatus !== StatusCodes.OK) {
        console.error(`eBay Auth Success Callback: updateEbayToken failed with status ${updatedStatus}`);
        return new Response('Failed to update eBay token.', {
            status: 500,
            headers: { 'Content-Type': 'text/html' }
        });
    }

    const destination = returnTo?.startsWith('/auth/') ? returnTo : '/auth/dashboard';
    console.log(`eBay Auth Success Callback: Token saved successfully, redirecting to ${destination}`);
    return new Response(null, { status: 302, headers: { Location: destination } });
}