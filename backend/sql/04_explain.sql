-- Use this same query before and after creating the index.
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM compression_algorithms
WHERE algorithm_status = 'published' AND compression_ratio >= 5.0
ORDER BY compression_ratio ASC, algorithm_id ASC
LIMIT 12 OFFSET 0;

EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM compression_algorithms
WHERE algorithm_status = 'published' AND compression_ratio >= 5.0;
