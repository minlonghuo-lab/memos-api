-- Additive and idempotent. Existing lists start at the implicit '0' revision.
-- Random tokens avoid collisions on same-second writes and offline timestamps.
CREATE TABLE IF NOT EXISTS owner_memo_revisions (
  creator_id INTEGER NOT NULL,
  row_status TEXT NOT NULL,
  revision TEXT NOT NULL,
  PRIMARY KEY (creator_id, row_status)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS owner_rev_memos_insert AFTER INSERT ON memos
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT NEW.creator_id, NEW.row_status, lower(hex(randomblob(16))) WHERE 1
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memos_delete AFTER DELETE ON memos
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT OLD.creator_id, OLD.row_status, lower(hex(randomblob(16))) WHERE 1
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memos_update AFTER UPDATE ON memos
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT NEW.creator_id, NEW.row_status, lower(hex(randomblob(16))) WHERE 1
  UNION ALL SELECT OLD.creator_id, OLD.row_status, lower(hex(randomblob(16)))
  WHERE OLD.creator_id != NEW.creator_id OR OLD.row_status != NEW.row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memo_resources_insert AFTER INSERT ON memo_resources
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id = NEW.memo_id GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memo_resources_delete AFTER DELETE ON memo_resources
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id = OLD.memo_id GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memo_resources_update AFTER UPDATE ON memo_resources
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id IN (OLD.memo_id, NEW.memo_id) GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memo_tags_insert AFTER INSERT ON memo_tags
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id = NEW.memo_id GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memo_tags_delete AFTER DELETE ON memo_tags
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id = OLD.memo_id GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_memo_tags_update AFTER UPDATE ON memo_tags
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id IN (OLD.memo_id, NEW.memo_id) GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_resources_update AFTER UPDATE ON resources
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id IN (SELECT memo_id FROM memo_resources WHERE resource_id = NEW.id) GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;

CREATE TRIGGER IF NOT EXISTS owner_rev_tags_update AFTER UPDATE ON tags
BEGIN
  INSERT INTO owner_memo_revisions (creator_id, row_status, revision)
  SELECT creator_id, row_status, lower(hex(randomblob(16))) FROM memos
  WHERE id IN (SELECT memo_id FROM memo_tags WHERE tag_id = NEW.id) GROUP BY creator_id, row_status
  ON CONFLICT (creator_id, row_status) DO UPDATE SET revision = excluded.revision;
END;
