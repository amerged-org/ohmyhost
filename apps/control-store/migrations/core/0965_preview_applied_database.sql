-- A preview records what its applied source declares for the database: whether one is declared and which
-- migration files the version holds (paths relative to the migrations folder, at most 128 of at most 512 characters) and
-- one digest of their names and contents. Closed JSON, no SQL; the bound holds the largest accepted value.
ALTER TABLE project_previews ADD COLUMN applied_database TEXT CHECK(applied_database IS NULL OR (json_valid(applied_database) AND json_type(applied_database)='object' AND length(applied_database) BETWEEN 2 AND 70000));
