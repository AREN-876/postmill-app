-- Exact reviewed ledger check is separate. This verifies the default-off
-- catalog and ACLs on the isolated migrated/restored database.
BEGIN READ ONLY;
DO $test$
DECLARE
  registry regclass := to_regclass('public."EditorialRealTestImageBinding"');
  predicate regprocedure := to_regprocedure('public.postmill_real_test_image_scope_v1(jsonb,text)');
BEGIN
  IF registry IS NULL OR predicate IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=registry AND relkind='r')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid=predicate AND prosecdef)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=registry
          AND tgname='EditorialRealTestImageBinding_immutable_v1' AND tgenabled='O')
  THEN RAISE EXCEPTION 'PM62_DEFAULT_OFF_SCHEMA_MISMATCH'; END IF;
  IF EXISTS (SELECT 1 FROM pg_class c
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
      WHERE c.oid=registry AND a.grantee=0)
     OR EXISTS (SELECT 1 FROM pg_attribute c
      CROSS JOIN LATERAL aclexplode(c.attacl) a WHERE c.attrelid=registry AND a.grantee=0)
     OR EXISTS (SELECT 1 FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid=predicate AND a.grantee=0 AND a.privilege_type='EXECUTE')
     OR EXISTS (SELECT 1 FROM public."EditorialRealTestImageBinding")
  THEN RAISE EXCEPTION 'PM62_DEFAULT_OFF_ACL_MISMATCH'; END IF;
END $test$;
ROLLBACK;
