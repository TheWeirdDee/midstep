-- The two captures on either side of the answer get more copies until they differ clearly, up to this many each.
ALTER TABLE onset_searches ADD COLUMN copies_max INTEGER NOT NULL DEFAULT 30 CHECK (copies_max BETWEEN 1 AND 40);
