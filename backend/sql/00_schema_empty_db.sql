-- Optional: ONLY for a new, empty archive_db. Existing lab databases do not need this.
CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY, full_name varchar(120), email varchar(120) NOT NULL UNIQUE,
  password varchar(255) NOT NULL
);
CREATE TABLE IF NOT EXISTS compression_algorithms (
  algorithm_id serial PRIMARY KEY, algorithm_name varchar(100) NOT NULL,
  algorithm_description text, algorithm_status varchar(20) NOT NULL DEFAULT 'draft',
  image_url varchar(255), video_url varchar(255), compression_ratio numeric(4,2),
  compression_speed_mbps integer, created_at timestamp NOT NULL DEFAULT now(),
  configured_at timestamp, creator_id integer NOT NULL REFERENCES users(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS algorithm_likes (
  like_id serial PRIMARY KEY, user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  algorithm_id integer NOT NULL REFERENCES compression_algorithms(algorithm_id) ON DELETE CASCADE,
  UNIQUE(user_id, algorithm_id)
);
