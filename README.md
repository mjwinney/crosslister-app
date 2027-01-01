# sv

Everything you need to build a Svelte project, powered by [`sv`](https://github.com/sveltejs/cli).

## Creating a project

If you're seeing this, you've probably already done this step. Congrats!

```bash
# create a new project in the current directory
npx sv create

# create a new project in my-app
npx sv create my-app
```

## Developing

Once you've created a project and installed dependencies with `npm install` (or `pnpm install` or `yarn`), start a development server:

```bash
npm run dev

# or start the server and open the app in a new browser tab
npm run dev -- --open
```

## Building

To create a production version of your app:

```bash
npm run build
```

You can preview the production build with `npm run preview`.

> To deploy your app, you may need to install an [adapter](https://svelte.dev/docs/kit/adapters) for your target environment.

## eBay account identity

The dashboard uses the eBay Identity API to retrieve the seller username when it is not already saved. Seller listing searches and ending listings use the Listing API. The eBay application must have the `commerce.identity.readonly` and `sell.listing` OAuth scopes available, and existing users must reconnect eBay to grant them. Existing connections can still refresh their previously granted scopes, but ending a listing requires the new write scope. Some users may receive an immutable ID instead of a username; the app does not save it as a seller username when it matches the returned user ID.

To require existing users to reconnect, first deploy the reauthorization-aware version of the app to all instances, then run this **once** in mongosh against the intended database:

```javascript
db.ebaytokens.updateMany({}, { $set: { reauthorizationRequired: true } })
```

Marked users are redirected to eBay when they next visit a protected eBay page, including in an existing session. Their saved credentials and seller username remain intact, and the flag is cleared when new credentials are saved after successful consent. Running the update again will also mark users who have already reconnected.

## eBay active inventory

The active-items page creates an inventory snapshot on the first visit. Keep the page open until the initial sync completes; an interrupted sync resumes or restarts on the next visit. Sorting, paging, and title search use the saved snapshot rather than querying eBay. Use **Refresh inventory** to sync again; the previous snapshot stays available until the refresh succeeds. Listings and prices can be stale between refreshes.

Snapshots and sync progress are stored per user in `ebay_active_inventory` and `ebay_active_inventory_sync`. A sync retrieves active listings in pages of 200, and refuses to publish incomplete results or inventories at eBay's 25,000-item response limit. On success, obsolete snapshots for that user are removed; unfinished snapshots use expiry as a fallback. Only one sync page per user is processed at a time; application-wide eBay quota management requires a separate shared rate limiter.

The inventory snapshot stores active membership and indexed original-listing dates; listing details such as title, price, and images are stored in `ebayitemmetadatas`. Existing snapshots with duplicated details remain readable and are replaced on the next successful refresh. Listing metadata can update during a refresh even if that refresh does not complete.

Listing search, ending and creating listings default to `https://graphqlapi.ebay.com/graphql`. Set `EBAY_GRAPHQL_ENDPOINT` to the appropriate GraphQL endpoint when using a different environment. The unsold page filters ended listings by quantities sold and must retrieve all ended listings; it reports an error if eBay cannot return a complete result. Relisting reads the live listing with Listing API `sellerListings`, ends it with Listing API `endListing` (reason `NOT_AVAILABLE`), then creates the replacement with `createListing`. Only fixed price eBay US listings with one available item and no variations are relisted; others are reported and left live. On the Active page, the Relist menu is greyed out for those listings, with a warning icon explaining why. Eligibility is recorded during inventory sync, so use **Refresh inventory** after a listing changes. A listing with relisting already enabled keeps the menu open so it can be turned off.

Automatic relisting skips records already marked sold. Before ending a listing, the app also requires eBay to report it as active with no items sold; missing status or sales data prevents relisting. Skipped listings retain their automatic relist settings.

The Sold page's Relisted field shows the date of the app's latest relist attempt, whether or not it succeeded. It shows Unknown when no attempt is recorded; relists performed outside the app are not tracked.

If `endListing` reports `LSTNG_USER_NOT_SELLER`, verify that the connected eBay account owns the listing, the listing ID is correct, and the configured endpoints use the same eBay environment. The relist error includes eBay's validation descriptions when provided.

Server logs prefixed `sellerListingSearch` show which listing method was called and the request and response pagination counts. They do not include access tokens or listing contents.

## Migrate eBay items

eBay items remain in `ebayitemmetadatas`, keyed by `userId` and `itemId`. Listing details are embedded in `listing`, sale details in `sold`, and purchase and relist fields remain at the top level. The app can read both the old and new layouts while users are migrated. `ebaysolds` is a separate per-user sync checkpoint and is not changed.

Before migrating, back up the database, deploy this version, stop all older app versions, and stop writes for the user being migrated (including scheduled relists and sync jobs). Verify that `MONGODB_URI` in the environment or `.env` points to the intended database. From the project root, run:

```powershell
node scripts\migrate-ebay-items.mjs "USER_ID"
```

The script moves that user's legacy listing and sale fields into the embedded objects, merges the old active and sold records, and deletes those old records only after copying them. For older metadata with no `itemId`, it restores `itemId` from a string `_id` (the original eBay item ID). Existing embedded values win over conflicting legacy values; otherwise, the active record's start time takes precedence over the old metadata listing time. Inspect the backup if a conflict needs review. Other users are untouched.

The script skips records it cannot safely migrate, including duplicate item records, missing or invalid item IDs, unexpected legacy fields, and individual write failures. It continues with other items and reports each skipped record by collection and `_id`. Related records for a conflicting or failed item are also skipped to avoid combining the wrong data. A run with skipped records exits with an error; review and resolve those records before rerunning. A database connection or cursor failure may still stop the entire run.

The migration is not transactional: if it fails partway through, keep writes stopped, inspect the error, and rerun it after correcting the problem. It is safe to rerun for the same user. Test the migrated user's item pages, relisting, dashboard, and reports before resuming writes.
