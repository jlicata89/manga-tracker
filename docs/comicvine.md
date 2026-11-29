# Comic Vine supplemental search

The optional adapter supports an explicit admin search of Comic Vine volume records using a server-side `COMICVINE_API_KEY`. A volume search result carries its provider identifier, name, detail-page URL and observation timestamp. The admin can review the attributed record alongside a local series. Publisher adapters remain responsible for English publication dates and edition identity.

## Access review

Reviewed November 22, 2026. Comic Vine requires its own API key for non-commercial use and requires a link back on pages showing its data. Its published guidance allows 200 requests per resource per hour and recommends caching. The wildcard robots group allowed access for the application when reviewed. The adapter checks the current robots policy at runtime. [API terms and limits](https://comicvine.gamespot.com/api/) · [Robots](https://comicvine.gamespot.com/robots.txt) · [Volume search example on the API forum](https://comicvine.gamespot.com/forums/bug-reporting-2/api-request-times-out-for-certain-queries-1908981/)

Searches use the fixed HTTPS search endpoint with `resources=volume` and a 20-result cap. Each result provides a direct attribution link. The request key is added only when sending the authenticated call. The reusable transport serializes requests, spaces uncached calls at least 19 seconds apart, retains validated results for 24 hours and respects HTTP Retry-After. An application-level quota response pauses requests for an hour. Credentials and full authenticated URLs are excluded from cache keys, returned errors and result metadata.

The fixture suite covers key absence, robots denial, validated response caching, volume identity, attribution, sanitized network errors and persisted cooldown. An authorized key is required to verify a live result in a deployment.
