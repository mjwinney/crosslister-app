import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cookies } from '@sveltejs/kit';

const mocks = vi.hoisted(() => ({ exchange: vi.fn(), update: vi.fn() }));
vi.mock('$lib/server/ebayUtils.js', () => ({ getTokensFromEbayResponse: mocks.exchange }));
vi.mock('$lib/server/DatabaseUtils', () => ({ StatusCodes: { OK: 0 }, updateEbayToken: mocks.update }));

import { GET } from './+server.js';

function callback() {
	const cookies: Cookies = {
		get: vi.fn((name: string) => name === 'ebay_oauth_state' ? 'state' : '/auth/dashboard'),
		getAll: vi.fn(), set: vi.fn(), delete: vi.fn(), serialize: vi.fn()
	};
	const session = { id: 'session', userId: 'user-1', token: 'session-token', createdAt: new Date(), updatedAt: new Date(), expiresAt: new Date() };
	const event = { locals: { session, user: null, ebayAccessToken: null, ebayRefreshToken: null }, url: new URL('https://app.example.test/callback?state=state'), cookies } as Parameters<typeof GET>[0];
	return GET(event);
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.update.mockResolvedValue(0);
});

describe('eBay reauthorization callback', () => {
	it('clears the flag with the newly issued tokens', async () => {
		mocks.exchange.mockResolvedValue({ status: 'success', data: { access_token: 'access', refresh_token: 'refresh', expires_in: 7200 } });
		expect((await callback()).status).toBe(302);
		expect(mocks.update).toHaveBeenCalledWith({
			userId: 'user-1', accessToken: 'access', refreshToken: 'refresh', expiresIn: 7200, reauthorizationRequired: false
		});
	});

	it('does not clear the flag when token exchange fails or returns incomplete tokens', async () => {
		mocks.exchange.mockResolvedValueOnce({ status: 'error', message: 'exchange failed' });
		expect((await callback()).status).toBe(500);
		mocks.exchange.mockResolvedValueOnce({ status: 'success', data: { access_token: 'access' } });
		expect((await callback()).status).toBe(502);
		expect(mocks.update).not.toHaveBeenCalled();
	});
});
