-- Optional cleanup: removes ONLY generated demonstration cards of the dedicated owner.
BEGIN;
DELETE FROM compression_algorithms
WHERE algorithm_name LIKE '[INDEX-DEMO] %'
  AND creator_id = (SELECT id FROM users WHERE email = 'index-demo@local.invalid');
COMMIT;
ANALYZE compression_algorithms;
