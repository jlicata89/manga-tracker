# Publisher access review • 2026-11-22
Seven Seas publishes a release table with date, title, category, ISBN and product link. Early digital releases have a separate listing. Read the public table once per cache period and index manga entries only. The page had no linked site-use terms and robots allows the listing while restricting administration paths. No published rate limit was identified. Private bibliographic use only. [Listing](https://sevenseasentertainment.com/release-dates/) · [Robots](https://sevenseasentertainment.com/robots.txt)

Kodansha’s US calendar groups print and digital products under published or releasing dates. The inspected terms govern private use and prohibit interference and automated account creation. Its default robots group allows the release calendar. Do not visit reader, account or search routes. Product URLs identify releases; the listing URL identifies the observation. [Calendar](https://kodansha.us/calendar/?type=manga) · [Terms](https://kodansha.us/terms-of-use/) · [Robots](https://kodansha.us/robots.txt)

VIZ requires prior written consent for automated indexing. Its adapter is unavailable for live collection. Users may record their own bibliographic observations manually. [Terms](https://www.viz.com/terms)

Each enabled source has one fixed HTTPS origin, rejects redirects and checks robots before a fetch. Default cache is 24 hours, one request at a time and at least three seconds between uncached requests. Retries preserve the existing catalog. Thumbnail URLs point to publisher-supplied references. No book-page assets are retrieved. Review policies and parser fixtures again when the sites change. Yen Press and Dark Horse await source review. Optional integrations include [authorized VIZ distributor files](additional-source.md) and [Comic Vine supplemental series search](comicvine.md).

## Investigate a delayed publisher sync

Check **Jobs > Publisher syncs**. `Scheduled listing revalidation deferred` means the cached listing is still fresh. Wait for expiry. For `Publisher requested backoff`, the worker honors the full deadline. On long pauses it wakes at most 24 hours later to check again. The next wake-up can be earlier than the next permitted HTTP request.

For the default Compose installation, open a database console from the deployment directory. If you override `DATABASE_URL`, use the database that the application actually uses.

```sh
docker compose exec postgres psql -X -v ON_ERROR_STOP=1 -U manga -d manga
```

```sql
SET TIME ZONE 'UTC';
SELECT origin, retry_at, retry_at - now() AS remaining
FROM provider_limits WHERE retry_at > now() ORDER BY retry_at;
```

Each row covers an entire origin. The application only extends stored deadlines. A restart alone cannot clear one. **Never shorten a publisher-requested pause, quota limit or crawl delay.** If the reason is uncertain or no active row matches, leave the database alone.

Only correct a confirmed local error after the publisher's own pause has certainly ended. Fixing a fast clock alone does not establish that a publisher's deadline has passed. With owner approval and a current backup, let active work finish, then stop the affected service from a second terminal (`docker compose stop worker` for calendars, `docker compose stop api` for Comic Vine searches). This clears the in-memory timer. Stopping the API interrupts all API requests. In the database console, replace **both** example values with the exact origin and UTC timestamp you inspected.

```sql
BEGIN;
UPDATE provider_limits SET retry_at = now()
WHERE origin = 'https://publisher.example'
  AND retry_at = TIMESTAMPTZ '2099-01-01 00:00:00+00'
  AND retry_at > now()
RETURNING origin, retry_at;
```

Run `COMMIT;` only if exactly the intended row was returned. Otherwise run `ROLLBACK;` and inspect again. A changed deadline will not match. After either outcome, exit with `\q` and start the service you stopped. Leave Redis and the listing cache intact.

- For calendars, run `docker compose start worker`. Delayed jobs keep their queue schedule. Check **Jobs** at the next scheduled wake-up.
- For Comic Vine, run `docker compose start api`. Verify the next permitted on-demand search in the app. Searches have no **Jobs** entry.
