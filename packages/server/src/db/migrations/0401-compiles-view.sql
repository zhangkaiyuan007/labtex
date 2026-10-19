-- WP4 (ARCH §6.2, §6.12): the build's complete BuildView as JSON. The 0000 columns cover what the cache
-- lookup and the retention policy query; the view adds what the API returns besides (pageCount, timeoutMs,
-- memoize, snapshotAt, firstError, …), so GET …/builds still answers after a build's directory (and its
-- meta.json) has been pruned. NULL only for rows written before this migration.
ALTER TABLE compiles ADD COLUMN view TEXT;
