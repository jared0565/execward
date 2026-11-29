-- The dependencies a project's code changes may add (task 3.2.2, FR-37).

-- A JSON list of names, each written "npm:name", in order. Empty until the owner
-- records a list. Empty, or anything that is not such a list, allows nothing.
ALTER TABLE projects ADD COLUMN dependency_allowlist TEXT;
