# Comic Vine supplemental search

The optional adapter supports an explicit admin search of Comic Vine volume records using a server-side `COMICVINE_API_KEY`. A volume search result carries its provider identifier, name, detail-page URL and observation timestamp. The admin can review the attributed record alongside a local series. Publisher adapters remain responsible for English publication dates and edition identity.

## Access review

Reviewed November 22, 2026. Comic Vine requires its own API key for non-commercial use and requires a link back on pages showing its data. Its published guidance allows 200 requests per resource per hour and recommends caching. The wildcard robots group allowed access for the application when reviewed. The adapter checks the current robots policy at runtime. [API terms and limits](https://comicvine.gamespot.com/api/) · [Robots](https://comicvine.gamespot.com/robots.txt) · [Volume search example on the API forum](https://comicvine.gamespot.com/forums/bug-reporting-2/api-request-times-out-for-certain-queries-1908981/)

Searches use the fixed HTTPS search endpoint with `resources=volume` and a 20-result cap. Each result provides a direct attribution link. The request key is added only when sending the authenticated call. The reusable transport serializes requests, spaces uncached calls at least 19 seconds apart, retains validated results for 24 hours and respects HTTP Retry-After. An application-level quota response pauses requests for an hour. Credentials and full authenticated URLs are excluded from cache keys, returned errors and result metadata.

The adapter checks the raw response, decoded names and links for echoes of the configured key, including percent encoding. It discards matching ETag and Last-Modified values both before caching and before conditional requests. A cached body containing the key is ignored and replaced on the next successful fetch. These checks use the current key and do not purge old database rows or backups.

Failed connections still count toward the request interval. A missing, malformed or out-of-range Retry-After value on HTTP 429 or 503 triggers a one-minute cooldown. A long valid deadline is retained. Jobs wake to recheck the stored deadline at most one day later by default, without contacting the publisher early. If the robots crawl delay exceeds the supported date range, collection stops until the policy can be rechecked.

The fixture suite covers key absence, robots denial, validated response caching, credential echoes, volume identity, attribution, sanitized network errors and persisted cooldown. An authorized key is required to verify a live result in a deployment.
