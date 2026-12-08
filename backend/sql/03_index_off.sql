-- Disable only the demonstration index, not the primary key or like index.
DROP INDEX IF EXISTS idx_compression_published_ratio_id;
ANALYZE compression_algorithms;
