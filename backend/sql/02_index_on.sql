CREATE INDEX IF NOT EXISTS idx_compression_published_ratio_id
ON compression_algorithms (compression_ratio, algorithm_id)
WHERE algorithm_status = 'published';
-- Support fetching like counts for individual visible cards.
CREATE INDEX IF NOT EXISTS idx_algorithm_likes_algorithm_id ON algorithm_likes (algorithm_id);
ANALYZE compression_algorithms;
