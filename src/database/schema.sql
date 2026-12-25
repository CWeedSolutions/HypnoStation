-- ============================================================================
-- HypnoStation Media Database Schema (SQLite)
-- Relational storage model for media items, tags, settings, and telemetry
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. Media Items (Clips, Soundbites, Pictures, Hypnotracks)
CREATE TABLE IF NOT EXISTS media_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT UNIQUE NOT NULL,                       -- Relative path, forward slashes
    media_type TEXT NOT NULL CHECK(media_type IN ('clip', 'soundbite', 'picture', 'hypnotrack')),
    title TEXT,
    duration REAL DEFAULT 0.0,
    thumbnail_path TEXT,
    file_size INTEGER DEFAULT 0,
    mtime INTEGER DEFAULT 0,
    view_count INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 2. Tags (Case-insensitive unique tag dictionary)
CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL COLLATE NOCASE
);

-- 3. Many-to-Many Relationship: Media Items <-> Tags
CREATE TABLE IF NOT EXISTS media_tags (
    media_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    PRIMARY KEY (media_id, tag_id),
    FOREIGN KEY (media_id) REFERENCES media_items(id) ON DELETE CASCADE,
    FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
);

-- 4. Key-Value Settings & State Table
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 5. Daily Usage & Telemetry Statistics Table
CREATE TABLE IF NOT EXISTS usage_stats_daily (
    stat_date TEXT NOT NULL,                              -- YYYY-MM-DD local date
    category TEXT NOT NULL,                               -- 'views' | 'layout_time' | 'effect_time' | 'file_count' | 'downloads' | 'extractions'
    sub_key TEXT NOT NULL DEFAULT 'all',                  -- e.g. 'clip'|'picture'|'soundbite' or effect key ('harmonic', 'vignette', etc.)
    value REAL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (stat_date, category, sub_key)
);

-- 6. Layout Interaction Events (Smart Loop & Fullscreen learning log)
CREATE TABLE IF NOT EXISTS layout_interaction_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    layout_id TEXT NOT NULL DEFAULT '',
    cell_index INTEGER NOT NULL DEFAULT 0,
    cell_region TEXT NOT NULL DEFAULT '',
    video_path TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    duration_sec REAL DEFAULT 0,
    session_elapsed_sec REAL DEFAULT 0,
    time_bucket TEXT NOT NULL DEFAULT '',
    stim_intensity REAL DEFAULT -1,
    climax_stage TEXT NOT NULL DEFAULT 'off',
    orchestrator_stage TEXT NOT NULL DEFAULT '',
    dwell_sec REAL DEFAULT 0,
    loop_count INTEGER DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'manual'
);

-- 7. Performance Indexes
CREATE INDEX IF NOT EXISTS idx_media_type ON media_items(media_type);
CREATE INDEX IF NOT EXISTS idx_media_path ON media_items(file_path);
CREATE INDEX IF NOT EXISTS idx_tag_name ON tags(name);
CREATE INDEX IF NOT EXISTS idx_media_tags_tag ON media_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_media_tags_media ON media_tags(media_id);
CREATE INDEX IF NOT EXISTS idx_usage_stats_category_date ON usage_stats_daily(category, stat_date);
CREATE INDEX IF NOT EXISTS idx_layout_events_ts ON layout_interaction_events(ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_layout_events_video ON layout_interaction_events(video_path);
CREATE INDEX IF NOT EXISTS idx_layout_events_type ON layout_interaction_events(event_type);

-- 7. Helper View: Media with Aggregated Tags
DROP VIEW IF EXISTS v_media_with_tags;
CREATE VIEW IF NOT EXISTS v_media_with_tags AS
SELECT
    m.id,
    m.file_path,
    m.media_type,
    m.title,
    m.duration,
    m.thumbnail_path,
    m.file_size,
    m.view_count,
    m.created_at,
    m.updated_at,
    COALESCE(GROUP_CONCAT(t.name, ','), '') AS tags
FROM media_items m
LEFT JOIN media_tags mt ON m.id = mt.media_id
LEFT JOIN tags t ON mt.tag_id = t.id
GROUP BY m.id;
