-- Up Migration

-- Phones are told of a programme again only when what they get of it changes:
-- not, for one, when its ledger accounts open.
DROP TRIGGER programmes_feed ON programmes;
CREATE TRIGGER programmes_feed AFTER INSERT OR UPDATE OF name, country, template, announced_at
  ON programmes FOR EACH ROW EXECUTE FUNCTION feed_programme();

-- Down Migration

DROP TRIGGER programmes_feed ON programmes;
CREATE TRIGGER programmes_feed AFTER INSERT OR UPDATE ON programmes
  FOR EACH ROW EXECUTE FUNCTION feed_programme();
