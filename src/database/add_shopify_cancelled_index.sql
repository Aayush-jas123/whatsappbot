-- Zoho cancel sweep: partial index over the cancellation-flagged hub rows.
--
-- WHY: the sweep picks its candidates with
--     ... WHERE s.shopify_cancelled_at IS NOT NULL ... ORDER BY order_id LIMIT 20
-- and Postgres had no way to satisfy that from an index. It sort-walked the
-- 57k-row order_id btree looking for the few hundred flagged rows, took longer
-- than the 30s statement_timeout, and the hourly tick died on its very first
-- query — the queue looked alive and moved nothing.
--
-- Partial (only flagged rows are indexed) because flags are rare: the index
-- stays small, and the two ordered LIMIT reads become index scans.
--
-- Safe to run repeatedly. Applied to production on 2026-11-30 with
-- CREATE INDEX CONCURRENTLY; src/database/db.js creates it at boot as well, so
-- this file is only for a manual/Supabase-editor handoff.
CREATE INDEX IF NOT EXISTS idx_ss_shopify_cancelled_order
    ON store_shoppers (order_id)
    WHERE shopify_cancelled_at IS NOT NULL;

ANALYZE store_shoppers;
