-- AUTH_DB only. No seed, no OAuth client, no Google account created by migration.
-- Composite parent key lets the DB bind the mapping to the exact account owner.
CREATE UNIQUE INDEX google_account_exact ON account(id,providerId,accountId,userId);
CREATE UNIQUE INDEX google_one_subject ON account(accountId) WHERE providerId='google';
CREATE UNIQUE INDEX google_one_owner ON account(userId) WHERE providerId='google';

-- This is a trust boundary, NOT a self-assertion accepted from CLI/stdin or HTTP.
-- No production writer is supplied in G1. Only prior verified admin evidence belongs here.
CREATE TABLE google_verified_grant (
 id TEXT PRIMARY KEY NOT NULL, origin TEXT NOT NULL, audience TEXT NOT NULL,
 sub TEXT NOT NULL CHECK(length(trim(sub))>0), approvedEmail TEXT NOT NULL CHECK(length(approvedEmail)>0),
 authUserId TEXT NOT NULL REFERENCES user(id), appUserId TEXT NOT NULL CHECK(length(appUserId)>0),
 validUntilMs INTEGER NOT NULL CHECK(typeof(validUntilMs)='integer'),
 consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1))
);
CREATE TABLE google_prebinding (
 accountRowId TEXT NOT NULL UNIQUE,
 provider TEXT NOT NULL CHECK(provider='google'), sub TEXT NOT NULL CHECK(length(trim(sub))>0),
 approvedEmail TEXT NOT NULL CHECK(length(approvedEmail)>0),
 authUserId TEXT NOT NULL UNIQUE REFERENCES user(id), appUserId TEXT NOT NULL UNIQUE,
 origin TEXT NOT NULL, audience TEXT NOT NULL, grantId TEXT NOT NULL UNIQUE REFERENCES google_verified_grant(id),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version>0),
 PRIMARY KEY(provider,sub),
 FOREIGN KEY(accountRowId,provider,sub,authUserId) REFERENCES account(id,providerId,accountId,userId)
);
