-- The level a project's results are reviewed at (task 4.2.7, docs/decisions/review-levels.md).

-- 1 to 4. Empty until the owner sets one: the plan's standard level is then used.
-- A level the plan does not offer becomes the next one down when it is read, and
-- anything that is not a level is read as 1, where no reviewer is asked.
ALTER TABLE projects ADD COLUMN review_level INTEGER;
