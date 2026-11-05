-- Fan award poll context; legacy generic polls have no award association.
ALTER TABLE polls ADD COLUMN award_json TEXT;
