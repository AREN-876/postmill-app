#!/usr/bin/env bash
# CI ONLY: actual 44 -> restore -> 61, then restore 61 into a separate PM62 target.
set -Eeuo pipefail
OLD=9f867ba77472b8574d60407112e2caebf5304eb4
BASELINE_61=e6ae8b1f74034d3ac8e4795a659c87fc705ddbe5
REL=libraries/nestjs-libraries/src/database/prisma
LEDGER=tools/deploy/editorial_migration_ledger.py
DB_OLD=edx_upgrade_source_44
DB_NEW=edx_upgrade_restored_44
DB_TARGET=edx_upgrade_restored_61
PGUSER=postmill-local

if [[ "${GITHUB_ACTIONS:-}" != 'true' || "${EDX_44_51_CI:-}" != '1' ||
      ! "${PG_CI_CONTAINER:-}" =~ ^[a-f0-9]{64}$ ]]; then
  echo 'REFUSED: no isolated, explicitly authorized GitHub Actions database' >&2
  exit 2
fi
C="$PG_CI_CONTAINER"
[[ "$(docker inspect "$C" --format '{{.Config.Image}}')" == 'postgres:17-alpine' ]]
[[ "$(docker exec "$C" psql -X -w -U "$PGUSER" -Atq -d postmill-db-local -c 'SELECT current_database()')" == 'postmill-db-local' ]]
for db in "$DB_OLD" "$DB_NEW" "$DB_TARGET"; do
  [[ "$(docker exec "$C" psql -X -w -U "$PGUSER" -Atq -d postgres -c "SELECT count(*) FROM pg_database WHERE datname='$db'")" == '0' ]]
done
sql() {
  docker exec -i "$C" psql -X -w -U "$PGUSER" -v ON_ERROR_STOP=1 -Atq -d "$1"
}
git cat-file -e "$OLD^{commit}"
git cat-file -e "$BASELINE_61^{commit}"
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
mkdir "$ROOT/44" "$ROOT/61"
git archive "$OLD" "$REL/schema.prisma" "$REL/migrations" | tar -xf - -C "$ROOT/44"
git archive "$BASELINE_61" "$REL/schema.prisma" "$REL/migrations" | tar -xf - -C "$ROOT/61"
OLD_SCHEMA="$ROOT/44/$REL/schema.prisma"
NEW_SCHEMA="$ROOT/61/$REL/schema.prisma"
TARGET_SCHEMA="$GITHUB_WORKSPACE/$REL/schema.prisma"
[[ -f "$OLD_SCHEMA" && -f "$NEW_SCHEMA" && -f "$TARGET_SCHEMA" ]]
[[ "$(find "${OLD_SCHEMA%/*}/migrations" -name migration.sql | wc -l)" == '44' ]]
[[ "$(find "${NEW_SCHEMA%/*}/migrations" -name migration.sql | wc -l)" == '61' ]]
[[ "$(find "${TARGET_SCHEMA%/*}/migrations" -name migration.sql | wc -l)" == '62' ]]
[[ -f "${OLD_SCHEMA%/*}/migrations/20261114090000_max_target_binding/migration.sql" ]]
[[ ! -d "${OLD_SCHEMA%/*}/migrations/20261119120000_editorial_draft_fence" ]]
[[ -f "${NEW_SCHEMA%/*}/migrations/20261120130000_editorial_human_review/migration.sql" ]]
ledger_query=$(python3 -B "$LEDGER" --query)
check_ledger() {
  sql "$1" <<< "$ledger_query" | python3 -B "$LEDGER" --exact "$2" --root "${3%/*}/migrations"
}

# Only isolated disposable DBs are created. Both migration sets are real.
docker exec "$C" createdb -U "$PGUSER" "$DB_OLD"
export DATABASE_URL="postgresql://postmill-local:postmill-local-pwd@127.0.0.1:5432/$DB_OLD"
npx --yes prisma@6.5.0 migrate deploy --schema "$OLD_SCHEMA"
check_ledger "$DB_OLD" 44 "$OLD_SCHEMA"
[[ "$(sql "$DB_OLD" <<'SQL'
SELECT count(*) FILTER(WHERE finished_at IS NOT NULL)::text||'|'||
       count(*) FILTER(WHERE finished_at IS NULL AND rolled_back_at IS NULL)::text
FROM "_prisma_migrations";
SQL
)" == '44|0' ]]
[[ "$(sql "$DB_OLD" <<'SQL'
SELECT migration_name FROM "_prisma_migrations" ORDER BY started_at DESC LIMIT 1;
SQL
)" == '20261114090000_max_target_binding' ]]

# Representative pre-existing ordinary records, not a simulated managed draft.
sql "$DB_OLD" <<'SQL'
INSERT INTO "Organization"(id,name,"updatedAt")
 VALUES('edx-ci-org-44','Temporary migration source',now());
INSERT INTO "Integration"(id,"organizationId","internalId",name,
  "providerIdentifier",type,token)
 VALUES('edx-ci-max-44','edx-ci-org-44','edx-ci-target-44',
        'Offline fake MAX','max','max','NO_REAL_MAX_TOKEN');
INSERT INTO "Campaign"(id,"organizationId",name,"updatedAt")
 VALUES('edx-ci-campaign-44','edx-ci-org-44','Offline campaign',now());
INSERT INTO "Post"(id,"organizationId","integrationId","group","state",
  "publishDate",content,"campaignId","approvalStatus","updatedAt")
 VALUES('edx-ci-original-post-44','edx-ci-org-44','edx-ci-max-44',
        'edx-ci-ordinary-group','DRAFT',now(),'Preserve this 44-migration draft',
        'edx-ci-campaign-44','pending',now());
SQL
[[ "$(sql "$DB_OLD" <<'SQL'
SELECT count(*) FROM "Post" WHERE id='edx-ci-original-post-44' AND state='DRAFT';
SQL
)" == '1' ]]

# PostgreSQL 17 logical backup, REAL restore, row + migration verification.
docker exec "$C" pg_dump -U "$PGUSER" -Fc --no-owner --no-acl \
  -f /tmp/edx-44-ci.dump "$DB_OLD"
docker exec "$C" pg_restore --list /tmp/edx-44-ci.dump >/dev/null
docker exec "$C" createdb -U "$PGUSER" "$DB_NEW"
docker exec "$C" pg_restore -U "$PGUSER" --exit-on-error \
  --no-owner --no-acl -d "$DB_NEW" /tmp/edx-44-ci.dump
check_ledger "$DB_NEW" 44 "$OLD_SCHEMA"
[[ "$(sql "$DB_NEW" <<'SQL'
SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL;
SQL
)" == '44' ]]
[[ "$(sql "$DB_NEW" <<'SQL'
SELECT count(*) FROM "Post"
WHERE id='edx-ci-original-post-44'
 AND state='DRAFT' AND content='Preserve this 44-migration draft';
SQL
)" == '1' ]]

# Strict upgrade, WITHOUT db push, auto-baseline or reset.
export DATABASE_URL="postgresql://postmill-local:postmill-local-pwd@127.0.0.1:5432/$DB_NEW"
npx --yes prisma@6.5.0 migrate deploy --schema "$NEW_SCHEMA"
check_ledger "$DB_NEW" 61 "$NEW_SCHEMA"
sql "$DB_NEW" <<'SQL'
DO $ci$
DECLARE want text[]:=ARRAY[
 '20261119120000_editorial_draft_fence',
 '20261119130000_editorial_draft_receipt',
 '20261119140000_editorial_exchange_target',
 '20261119150000_editorial_decision_outbox',
 '20261119160000_editorial_decision_result',
 '20261120120000_editorial_delivery_read',
 '20261120130000_editorial_human_review',
 '20261121120000_editorial_release_command',
 '20261122190000_editorial_delivery_reservation',
 '20261123150000_editorial_pre_review_text_install',
 '20261124100000_editorial_delivery_recovery',
 '20261124120000_editorial_text_revision',
 '20261124140000_editorial_mock_image_import',
 '20261124160000_editorial_mock_image_review',
 '20261124180000_editorial_mock_image_release',
 '20261124200000_editorial_live_image_import',
 '20261125200000_editorial_live_image_release'
];
body jsonb; scope jsonb; prepared jsonb; one jsonb; two jsonb; seen jsonb;
pid text; digest text;
BEGIN
 IF (SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL)<>61
 OR EXISTS(SELECT 1 FROM "_prisma_migrations"
           WHERE finished_at IS NULL AND rolled_back_at IS NULL)
 OR (SELECT count(*) FROM "_prisma_migrations" WHERE migration_name=ANY(want)
      AND finished_at IS NOT NULL)<>17
 OR to_regclass('public."EditorialDraftReceipt"') IS NULL
 OR to_regclass('public."EditorialDecisionResult"') IS NULL
 OR to_regclass('public."EditorialRelease"') IS NULL
 OR to_regclass('public."EditorialDeliveryReservation"') IS NULL
 OR to_regclass('public."EditorialDeliveryRecovery"') IS NULL
 OR to_regclass('public."EditorialTextRevision"') IS NULL
 OR to_regclass('public."EditorialImageImportReceipt"') IS NULL
 OR to_regprocedure('postmill_import_editorial_revision_v1(jsonb,text,text,text,text,jsonb)') IS NULL
 OR to_regprocedure('postmill_reserve_editorial_recovery_v1(jsonb,text,text,text,text)') IS NULL
 OR to_regprocedure('postmill_reserve_editorial_delivery_v1(jsonb,text,text,text)') IS NULL
 OR to_regprocedure('postmill_release_editorial_story_v1(text,text,text,text,text,jsonb)') IS NULL
 OR to_regprocedure('postmill_release_live_editorial_story_v1(text,text,text,text,text,jsonb,jsonb,jsonb,bytea)') IS NULL
 OR to_regprocedure('postmill_read_live_release_photo_v1(text,text,text,boolean,text)') IS NULL
 OR to_regprocedure('postmill_exchange_create_v1(jsonb,text)') IS NULL
 OR (SELECT count(*) FROM "Post" WHERE id='edx-ci-original-post-44'
    AND state='DRAFT' AND content='Preserve this 44-migration draft'
    AND "editorialTaskId" IS NULL)<>1
 THEN RAISE EXCEPTION 'EDX_44_TO_61_MIGRATION_FAILED'; END IF;

 body:=jsonb_build_object('title','Synthetic upgraded draft',
   'parts',jsonb_build_array(repeat('a',2900),repeat('b',2900),repeat('c',2900)));
 scope:=jsonb_build_object('org_id','edx-ci-org-44',
   'integration_id','edx-ci-max-44','campaign_id','edx-ci-campaign-44',
   'channel_id','42','profile_ref','life-stories-terra-test@v1',
   'is_test',true,'image_mode','disabled');
 digest:=encode(sha256(convert_to(body::text,'UTF8')),'hex');
 prepared:=jsonb_build_object(
   'schema_version',1,'task_id','804','scope',scope,'content',body,
   'text',jsonb_build_object('revision',1,'sha256',digest),
   'firstPart',(body->>'title')||E'\n\n'||(body->'parts'->>0),
   'continuationText',(body->'parts'->>1)||E'\n'||
     '────────────────────────'||E'\n'||(body->'parts'->>2));
 one:=postmill_exchange_create_v1(prepared,'edx-ci-target-44');
 two:=postmill_exchange_create_v1(prepared,'edx-ci-target-44');
 seen:=postmill_read_editorial_draft_v1(scope,'804','edx-ci-target-44');
 pid:=one->'receipt'->'binding'->>'post_id';
 IF one->'created' IS DISTINCT FROM 'true'::jsonb
 OR two->'created' IS DISTINCT FROM 'false'::jsonb
 OR one->'receipt' IS DISTINCT FROM two->'receipt'
 OR seen->'receipt' IS DISTINCT FROM one->'receipt'
 OR seen->'native_verified' IS DISTINCT FROM 'true'::jsonb
 OR one->'receipt'->'text'->>'sha256' IS DISTINCT FROM digest
 OR one->'receipt'->'publishable' IS DISTINCT FROM 'false'::jsonb
 OR one->'receipt'->'dispatch_authorized' IS DISTINCT FROM 'false'::jsonb
 OR (SELECT count(*) FROM "EditorialDraftReceipt")<>1
 OR (SELECT count(*) FROM "Post" WHERE "organizationId"='edx-ci-org-44')<>2
 OR NOT EXISTS(SELECT 1 FROM "Post" WHERE id=pid AND state='DRAFT'
               AND "approvalStatus"='pending')
 THEN RAISE EXCEPTION 'EDX_44_TO_61_DRAFT_UNSAFE'; END IF;
 BEGIN
   UPDATE "Post" SET state='QUEUE' WHERE id=pid;
   RAISE EXCEPTION 'EDX_MANAGED_DRAFT_PUBLISH_ALLOWED';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN
   IF SQLERRM<>'EDITORIAL_MANAGED_DRAFT_FROZEN' THEN RAISE; END IF;
 END;
END $ci$;
SELECT 'EDX_REAL_44_BACKUP_RESTORE_61_SQL_OK';
SQL
sql "$DB_NEW" < tools/db/editorial-image-full-assertions.sql
sql "$DB_NEW" < tools/db/editorial-live-image-full-assertions.sql
# Full Prisma schema drift on an actual upgraded, non-empty database.
npx --yes prisma@6.5.0 migrate diff --from-url "$DATABASE_URL" \
  --to-schema-datamodel "$NEW_SCHEMA" --exit-code
echo 'POSTMILL_44_TO_61_ISOLATED_DRILL_OK'

# Keep the verified 61 database for rollback evidence. Upgrade only its
# separately restored clone. Preserve all ACLs in the second dump.
docker exec "$C" pg_dump -U "$PGUSER" -Fc --no-owner \
  -f /tmp/edx-61-ci.dump "$DB_NEW"
docker exec "$C" pg_restore --list /tmp/edx-61-ci.dump >/dev/null
docker exec "$C" createdb -U "$PGUSER" "$DB_TARGET"
docker exec "$C" pg_restore -U "$PGUSER" --exit-on-error \
  --no-owner -d "$DB_TARGET" /tmp/edx-61-ci.dump
check_ledger "$DB_TARGET" 61 "$NEW_SCHEMA"

disabled_draft() {
  sql "$1" <<'SQL'
SELECT postmill_read_editorial_draft_v1(request->'scope',request->>'task_id','edx-ci-target-44')
FROM "EditorialDraftReceipt" WHERE request->>'task_id'='804';
SQL
}
before=$(disabled_draft "$DB_NEW")
[[ -n "$before" && "$(disabled_draft "$DB_TARGET")" == "$before" ]]

export DATABASE_URL="postgresql://postmill-local:postmill-local-pwd@127.0.0.1:5432/$DB_TARGET"
npx --yes prisma@6.5.0 migrate deploy --schema "$TARGET_SCHEMA"
check_ledger "$DB_TARGET" 62 "$TARGET_SCHEMA"
sql "$DB_TARGET" < tools/db/editorial-pm62-schema-assertions.sql
[[ "$(disabled_draft "$DB_TARGET")" == "$before" ]]
sql "$DB_TARGET" <<'SQL'
DO $test$
DECLARE prepared jsonb; replay jsonb; current_draft jsonb;
BEGIN
 SELECT request INTO STRICT prepared FROM "EditorialDraftReceipt" WHERE request->>'task_id'='804';
 replay:=postmill_exchange_create_v1(prepared,'edx-ci-target-44');
 current_draft:=postmill_read_editorial_draft_v1(prepared->'scope','804','edx-ci-target-44');
 IF replay->'created' IS DISTINCT FROM 'false'::jsonb
    OR replay->'receipt' IS DISTINCT FROM current_draft->'receipt'
    OR current_draft->'receipt'->>'image_mode' IS DISTINCT FROM 'disabled'
    OR (SELECT count(*) FROM "EditorialDraftReceipt")<>1
 THEN RAISE EXCEPTION 'PM62_DISABLED_DRAFT_COMPATIBILITY_MISMATCH'; END IF;
END $test$;
SQL
check_ledger "$DB_NEW" 61 "$NEW_SCHEMA"
[[ "$(disabled_draft "$DB_NEW")" == "$before" ]]
npx --yes prisma@6.5.0 migrate diff --from-url "$DATABASE_URL" \
  --to-schema-datamodel "$TARGET_SCHEMA" --exit-code
echo 'POSTMILL_61_TO_62_ISOLATED_DRILL_OK'
