-- @g1-statement
ALTER TABLE session ADD COLUMN googleGrantId TEXT;
-- @g1-statement
ALTER TABLE session ADD COLUMN googleVersion INTEGER;
-- @g1-statement
CREATE TRIGGER google_session_f BEFORE INSERT ON session
WHEN NEW.googleGrantId IS NOT NULL OR NEW.googleVersion IS NOT NULL
BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM google_prebinding b
  JOIN account a ON a.id=b.accountRowId AND a.providerId=b.provider AND a.accountId=b.sub AND a.userId=b.authUserId
  JOIN user u ON u.id=a.userId
  WHERE b.grantId=NEW.googleGrantId AND b.active=1 AND b.version=NEW.googleVersion AND b.authUserId=NEW.userId
 ) THEN RAISE(ABORT,'google_session_denied') END;
END;
-- @g1-statement
CREATE TRIGGER google_binding_update BEFORE UPDATE ON google_prebinding
WHEN NOT (OLD.active=1 AND NEW.active=0 AND NEW.version=OLD.version+1
 AND NEW.accountRowId=OLD.accountRowId AND NEW.grantId=OLD.grantId AND NEW.authUserId=OLD.authUserId
 AND NEW.appUserId=OLD.appUserId AND NEW.provider=OLD.provider AND NEW.sub=OLD.sub
 AND NEW.approvedEmail=OLD.approvedEmail AND NEW.origin=OLD.origin AND NEW.audience=OLD.audience)
BEGIN
 SELECT RAISE(ABORT,'google_binding_change_denied');
END;
-- @g1-statement
CREATE TRIGGER google_binding_delete BEFORE DELETE ON google_prebinding
BEGIN
 SELECT RAISE(ABORT,'google_binding_delete_denied');
END;
