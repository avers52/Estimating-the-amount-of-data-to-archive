-- Run once in archive_db, after the existing lab tables have been created.
-- Dedicated technical owner cannot log in with a valid bcrypt password.
BEGIN;
INSERT INTO users (full_name, email, password)
VALUES ('Данные для демонстрации индекса', 'index-demo@local.invalid', '!disabled!')
ON CONFLICT (email) DO NOTHING;
INSERT INTO compression_algorithms
  (algorithm_name, algorithm_description, algorithm_status, image_url, video_url,
   compression_ratio, compression_speed_mbps, created_at, configured_at, creator_id)
SELECT
  '[INDEX-DEMO] Алгоритм ' || g,
  'Тестовая услуга для демонстрации индексов и пагинации № ' || g,
  'published', 'gzip_draft.png', 'gzip_process.mp4',
  CASE WHEN g % 1000 = 0 THEN 5.00 ELSE 1 + (g % 300)::numeric / 100 END,
  100 + (g % 900), now(), now(), u.id
FROM generate_series(1, 150000) AS g
CROSS JOIN (SELECT id FROM users WHERE email = 'index-demo@local.invalid') AS u
WHERE NOT EXISTS (SELECT 1 FROM compression_algorithms WHERE algorithm_name LIKE '[INDEX-DEMO] %');
COMMIT;
ANALYZE compression_algorithms;
SELECT count(*) AS published_total FROM compression_algorithms WHERE algorithm_status = 'published';
SELECT count(*) AS demo_total FROM compression_algorithms WHERE algorithm_name LIKE '[INDEX-DEMO] %';
