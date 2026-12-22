-- Storage bucket for caching supplier feeds that a Cloudflare Worker cannot
-- reliably fetch directly.
--
-- The Nokaut catalogue feed (the only feed with product title/image/category --
-- the data the full sync needs to create new products) returns a real ~15MB+
-- XML file to an ordinary browser or a GitHub Actions runner, but 0 bytes to
-- this Worker's own outbound fetch. Confirmed by downloading the feed directly:
-- identical URL, identical format, only the requesting network differs. This is
-- a request-origin block on the supplier's side, not a dead feed, a format
-- change, or anything fixable from inside the Worker.
--
-- A GitHub Actions workflow (whose IP ranges this supplier does not block --
-- this exact integration ran from GitHub Actions successfully before the
-- Cloudflare migration) fetches the feed on a schedule and uploads it here. The
-- sync route then falls back to this cached copy whenever its own direct fetch
-- comes back empty, so new-product discovery keeps working regardless of
-- whether the direct fetch is blocked on any given run.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'supplier-feeds',
    'supplier-feeds',
    true,
    52428800, -- 50MB: the feed has run close to 18MB before; leaves headroom for growth
    ARRAY['application/xml', 'text/xml', 'text/plain']
)
ON CONFLICT (id) DO NOTHING;

-- Public read: the sync route fetches this with a plain, unauthenticated GET,
-- the same way it already reads the public "media" bucket for hero videos.
CREATE POLICY "Public can view supplier feed cache"
ON storage.objects FOR SELECT
TO public
USING (bucket_id = 'supplier-feeds');

-- No INSERT/UPDATE/DELETE policy for anon/authenticated: only the service role
-- (used by the GitHub Actions workflow and by the sync route itself) can write
-- here, and the service role bypasses RLS entirely, so it needs no policy of
-- its own to upload or overwrite the cached file.
