import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from '$env/dynamic/private';

vi.mock('./DatabaseUtils', () => ({
	updateEbayToken: vi.fn().mockResolvedValue(0)
}));

import { buildEbayAuthURL, getUser, refreshEbayToken } from './ebayUtils';

const locals = { ebayAccessToken: 'test-token', ebayRefreshToken: 'test-refresh', session: { userId: 'user-1' } } as App.Locals;
const originalApizEndpoint = env.EBAY_APIZ_ENDPOINT;
const originalAuthEndpoint = env.EBAY_AUTH_ENDPOINT;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	env.EBAY_APIZ_ENDPOINT = originalApizEndpoint;
	env.EBAY_AUTH_ENDPOINT = originalAuthEndpoint;
});

describe('eBay Identity user lookup', () => {
	it('retrieves the seller username using a user access token', async () => {
		env.EBAY_APIZ_ENDPOINT = 'https://apiz.example.test/';
		const fetchMock = vi.fn().mockResolvedValue(Response.json({ username: 'seller', userId: 'immutable-id' }));
		vi.stubGlobal('fetch', fetchMock);

		expect(await getUser(locals)).toEqual({ status: 'success', data: 'seller' });
		expect(fetchMock).toHaveBeenCalledWith(
			'https://apiz.example.test/commerce/identity/v1/user/',
			expect.objectContaining({
				method: 'GET',
				headers: { Accept: 'application/json', Authorization: 'Bearer test-token' }
			})
		);
	});

	it.each([
		[{ userId: 'immutable-id' }, 'Username not found in eBay Identity response'],
		[{ username: 'immutable-id', userId: 'immutable-id' }, 'eBay did not provide a seller username']
	])('rejects unusable Identity responses', async (body, message) => {
		env.EBAY_APIZ_ENDPOINT = 'https://apiz.example.test/';
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));
		expect(await getUser(locals)).toEqual({ status: 'error', message });
	});

	it('reports authorization failures without exposing the response body', async () => {
		env.EBAY_APIZ_ENDPOINT = 'https://apiz.example.test/';
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private response', { status: 403 })));
		expect(await getUser(locals)).toEqual({
			status: 'error',
			message: 'eBay Identity API error: 403. Reconnect eBay and verify Identity API access.'
		});
	});

	it('reports invalid JSON rather than treating it as a valid profile', async () => {
		env.EBAY_APIZ_ENDPOINT = 'https://apiz.example.test/';
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('invalid JSON')));
		expect(await getUser(locals)).toEqual({ status: 'error', message: 'Error retrieving eBay user' });
	});
});

describe('eBay Identity authorization', () => {
	it('requests Identity access alongside the existing scopes', async () => {
		env.EBAY_AUTH_ENDPOINT = 'https://auth.example.test/';
		const result = await buildEbayAuthURL();
		expect(result.status).toBe('success');
		if (result.status !== 'success') throw new Error(result.message);
		expect(new URL(result.data).searchParams.get('scope')?.split(' ')).toEqual([
			'https://api.ebay.com/oauth/api_scope/sell.inventory',
			'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
			'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
			'https://api.ebay.com/oauth/api_scope/sell.listing.read'
		]);
	});

	it('refreshes with the originally granted scopes for old and new connections', async () => {
		const fetchMock = vi.fn().mockResolvedValue(Response.json({ access_token: 'new-token', expires_in: 7200 }));
		vi.stubGlobal('fetch', fetchMock);
		const requestLocals = { ...locals };
		expect(await refreshEbayToken(requestLocals)).toBe(true);
		const body = new URLSearchParams(fetchMock.mock.calls[0][1].body);
		expect(body.get('grant_type')).toBe('refresh_token');
		expect(body.has('scope')).toBe(false);
		expect(requestLocals.ebayAccessToken).toBe('new-token');
	});
});
