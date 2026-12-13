-- An empty registry keeps the real-image route disabled. Provision its one
-- immutable row through an independently authorized owner operation.
BEGIN;

CREATE TABLE public."EditorialRealTestImageBinding" (
 "singleton" boolean PRIMARY KEY DEFAULT true CHECK ("singleton"),
 "orgId" text NOT NULL CHECK ("orgId" ~ '^[A-Za-z0-9_.:-]{1,200}$'),
 "integrationId" text NOT NULL CHECK ("integrationId" ~ '^[A-Za-z0-9_.:-]{1,200}$'
   AND "integrationId" NOT LIKE 'fixture:%' AND "integrationId" NOT LIKE 'mock-review-%'),
 "campaignId" text NOT NULL CHECK ("campaignId" ~ '^[A-Za-z0-9_.:-]{1,200}$'),
 "profileRef" text NOT NULL CHECK ("profileRef" ~ '^[a-z][a-z0-9_-]{0,63}@v[1-9][0-9]{0,8}$')
);
REVOKE ALL ON TABLE public."EditorialRealTestImageBinding" FROM PUBLIC;
CREATE TRIGGER "EditorialRealTestImageBinding_immutable_v1"
 BEFORE UPDATE OR DELETE OR TRUNCATE ON public."EditorialRealTestImageBinding"
 FOR EACH STATEMENT EXECUTE FUNCTION public.postmill_editorial_decision_immutable_v1();

-- A caller or writable session GUC cannot provision this binding. No new locks.
CREATE FUNCTION public.postmill_real_test_image_scope_v1(s jsonb,target text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $fn$
 SELECT target IS NOT DISTINCT FROM 'max:-73052031470103'
 AND NOT EXISTS (
  SELECT 1 FROM pg_roles r
  WHERE (r.rolname=session_user OR pg_has_role(session_user,r.oid,'SET'))
    AND (has_table_privilege(r.oid,'public."EditorialRealTestImageBinding"',
           'INSERT, UPDATE, DELETE, TRUNCATE')
      OR has_any_column_privilege(r.oid,'public."EditorialRealTestImageBinding"','INSERT, UPDATE')))
 AND EXISTS (
  SELECT 1 FROM public."EditorialRealTestImageBinding" b WHERE s=jsonb_build_object(
   'org_id',b."orgId",'integration_id',b."integrationId",'campaign_id',b."campaignId",
   'channel_id','4','profile_ref',b."profileRef",'is_test',true,'image_mode','after_text_approval'))
$fn$;
REVOKE ALL ON FUNCTION public.postmill_real_test_image_scope_v1(jsonb,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION postmill_exchange_create_v1(p jsonb, target text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE initial jsonb; verified jsonb;
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'EDITORIAL_REQUIRES_READ_COMMITTED' USING ERRCODE='25000'; END IF;
 -- The historical fixture uses the same native receipt machinery.
 IF p->'scope'->>'image_mode'='after_text_approval'
 AND NOT (coalesce(public.postmill_mock_image_review_scope_v1(p->'scope',target),false)
   OR public.postmill_real_test_image_scope_v1(p->'scope',target)) THEN
  RAISE EXCEPTION 'EDITORIAL_REAL_IMAGE_SCOPE' USING ERRCODE='55000';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(p->'scope'->>'org_id',p->>'task_id')::text,0));
 PERFORM postmill_check_editorial_target_v1(p->'scope',target);
 initial:=postmill_create_editorial_draft_v1(p);
 verified:=postmill_read_editorial_draft_v1(p->'scope',p->>'task_id',target);
 IF verified IS NULL OR verified->'receipt' IS DISTINCT FROM initial->'receipt' THEN
  RAISE EXCEPTION 'EDITORIAL_DRAFT_MISMATCH' USING ERRCODE='55000'; END IF;
 RETURN verified||jsonb_build_object('created',initial->'created');
END $fn$;

CREATE OR REPLACE FUNCTION postmill_live_image_context_v1(org text,pid text,task text,target text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE s jsonb; verified jsonb; review jsonb; state jsonb; media jsonb;
BEGIN
 IF target IS DISTINCT FROM 'max:-73052031470103'
 OR (pid ~ '^[0-9a-f]{32}$') IS NOT TRUE THEN RETURN NULL; END IF;
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'EDITORIAL_REQUIRES_READ_COMMITTED' USING ERRCODE='25000'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(org,task)::text,0));
 SELECT r.request->'scope' INTO s FROM "EditorialDraftReceipt" r JOIN "Post" p ON p.id=r."postId"
 WHERE p.id=pid AND p."organizationId"=org AND p."editorialTaskId"=task;
 IF NOT FOUND OR (s->'is_test'='true'::jsonb AND s->>'org_id'=org
  AND ((org='org-modes' AND s->>'integration_id' LIKE 'mock-review-%'
       AND s->>'image_mode' IN ('automatic','manual','after_text_approval'))
       OR postmill_real_test_image_scope_v1(s,target))) IS NOT TRUE
 THEN RETURN NULL; END IF;
 verified:=postmill_read_editorial_draft_v1(s,task,target);
 IF verified IS NULL OR verified->'receipt'->'binding'->>'post_id' IS DISTINCT FROM pid THEN RETURN NULL; END IF;
 review:=postmill_editorial_confirmed_v1(pid); state:=review->'last_confirmed_state';
 IF state IS NULL OR state->'binding' IS DISTINCT FROM verified->'receipt'->'binding'
  OR state->'text' IS DISTINCT FROM verified->'receipt'->'text' THEN RETURN NULL; END IF;
 IF jsonb_typeof(state->'image')='object' THEN
  SELECT jsonb_build_object('file_id',f.id,'path',f.path,'sha256',b."assetSha256",
    'revision',a.revision,'size_bytes',f."fileSize",'mime','image/jpeg','asset',a.proof->'manifest'->0)
  INTO media FROM "EditorialImageImport" a JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
   JOIN "File" f ON f.id=b."fileId"
  WHERE a."postId"=pid AND a.proof->'state'->'image'=state->'image'
   AND f."organizationId"=org AND f."deletedAt" IS NULL AND f."folderId" IS NULL
   AND f.path=b."storagePath" AND f.path='editorial-private:v1:'||a.id||'.jpg' AND f."fileSize"=(a.proof->'manifest'->0->>'size_bytes')::int
   AND b."assetSha256"=a.proof->'manifest'->0->>'sha256'
   AND f.metadata->>'internal'='editorial-live'
   AND f.metadata->>'mimeType'='image/jpeg' AND f.metadata->>'sha256'=b."assetSha256"
   AND a.proof->'manifest'->0->>'mime'='image/jpeg'
   AND f.metadata->'dimensions'=jsonb_build_object('width',a.proof->'manifest'->0->'width','height',a.proof->'manifest'->0->'height');
  IF NOT FOUND THEN RAISE EXCEPTION 'EDITORIAL_IMAGE_MEDIA_MISMATCH' USING ERRCODE='55000'; END IF;
 END IF;
 RETURN jsonb_build_object('scope',s,'state',state,'status',review->>'status','media',media,
 'publishable',false,'dispatch_authorized',false);
END $fn$;

CREATE OR REPLACE FUNCTION postmill_live_image_validate_v1(ctx jsonb,p jsonb) RETURNS integer
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE before_state jsonb:=ctx->'state'; ev jsonb:=p->'install_event'; a jsonb:=p->'manifest'->0;
 next_state jsonb; rev integer; seq bigint;
BEGIN
 IF (ctx->>'status' IN ('idle','image_import_uncertain')
 AND before_state->'rejected'='false'::jsonb AND before_state->'final_approved'='false'::jsonb
 AND before_state->>'text_status' IN ('pending','approved')
 AND (before_state->>'image_mode'<>'after_text_approval' OR before_state->>'text_status'='approved')
 AND before_state->'image_compatible'='false'::jsonb AND jsonb_typeof(before_state->'image_intent')='string'
 AND jsonb_typeof(p)='object' AND octet_length(p::text)<=32768
 AND p ?& ARRAY['channel_id','install_event_id','install_payload_sha256','install_event','state','manifest','publishable','dispatch_authorized']
 AND p-ARRAY['channel_id','install_event_id','install_payload_sha256','install_event','state','manifest','publishable','dispatch_authorized']='{}'::jsonb
 AND p->'publishable'='false'::jsonb AND p->'dispatch_authorized'='false'::jsonb
 AND p->'channel_id'=ctx->'scope'->'channel_id'
 AND jsonb_typeof(p->'manifest')='array' AND jsonb_array_length(p->'manifest')=1
 AND jsonb_typeof(a)='object' AND a ?& ARRAY['asset_id','sha256','mime','width','height','size_bytes','provider','model','plan_id']
 AND a-ARRAY['asset_id','sha256','mime','width','height','size_bytes','provider','model','plan_id']='{}'::jsonb
 AND (ctx->'scope'->>'integration_id' LIKE 'mock-review-%' OR a->>'provider'='openai')
 AND a->>'asset_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 AND a->>'plan_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 AND a->>'sha256' ~ '^[0-9a-f]{64}$' AND a->>'mime'='image/jpeg'
 AND jsonb_typeof(a->'size_bytes')='number' AND a->>'size_bytes' ~ '^[1-9][0-9]{0,6}$'
 AND (a->>'size_bytes')::int BETWEEN 4 AND 8388608
 AND ((a->>'provider'='openai' AND a->>'model'='gpt-image-2.6-flare' AND a->'width'='1536'::jsonb AND a->'height'='1024'::jsonb)
 OR (a->>'provider'='fal' AND a->>'model' IN ('fal-ai/flux-2/klein/9b','fal-ai/flux/schnell') AND a->'width'='1152'::jsonb AND a->'height'='768'::jsonb))
 AND jsonb_typeof(ev)='object' AND ev ?& ARRAY['schema_version','event_id','producer','actor_id','occurred_at','binding','expected_seq','action','text','image','feedback','request_id','revision_content']
 AND ev-ARRAY['schema_version','event_id','producer','actor_id','occurred_at','binding','expected_seq','action','text','image','feedback','request_id','revision_content']='{}'::jsonb
 AND ev->'schema_version'='1'::jsonb AND ev->>'producer'='operator' AND ev->>'action'='install_image'
 AND ev->>'event_id'=p->>'install_event_id' AND length(ev->>'event_id') BETWEEN 1 AND 200
 AND length(ev->>'actor_id') BETWEEN 1 AND 200
 AND ev->>'occurred_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
 AND ev->'binding'=before_state->'binding' AND ev->'expected_seq'=before_state->'seq'
 AND ev->'text'=before_state->'text' AND ev->'image'=before_state->'image'
 AND ev->>'feedback'='' AND ev->'request_id'=before_state->'image_intent'
 AND ev->>'event_id'='live-image:'||(a->>'plan_id')
 AND jsonb_typeof(ev->'revision_content')='object'
 AND ev->'revision_content' ?& ARRAY['plan_id','plan_sha256','asset_sha256']
 AND (ev->'revision_content')-ARRAY['plan_id','plan_sha256','asset_sha256']='{}'::jsonb
 AND ev->'revision_content'->'plan_id'=a->'plan_id'
 AND ev->'revision_content'->'asset_sha256'=a->'sha256'
 AND ev->'revision_content'->>'plan_sha256' ~ '^[0-9a-f]{64}$'
 AND p->>'install_payload_sha256'=encode(sha256(convert_to(ev::text,'UTF8')),'hex')) IS NOT TRUE
 THEN RAISE EXCEPTION 'EDITORIAL_IMAGE_PROOF_INVALID' USING ERRCODE='22023'; END IF;
 seq:=(before_state->>'seq')::bigint; rev:=coalesce((before_state->'image'->>'revision')::int,0);
 IF seq=9223372036854775807 OR rev=2147483647 THEN RAISE EXCEPTION 'EDITORIAL_IMAGE_LIMIT' USING ERRCODE='55000'; END IF;
 rev:=rev+1;
 next_state:=before_state||jsonb_build_object('seq',(seq+1)::text,'image',jsonb_build_object(
  'revision',rev,'sha256',encode(sha256(convert_to((p->'manifest')::text,'UTF8')),'hex')),
  'image_compatible',true,'image_intent',NULL,'final_approved',false);
 IF p->'state' IS DISTINCT FROM next_state THEN
  RAISE EXCEPTION 'EDITORIAL_IMAGE_PROOF_STATE_MISMATCH' USING ERRCODE='55000'; END IF;
 RETURN rev;
END $fn$;

CREATE OR REPLACE FUNCTION postmill_editorial_next_state_v1(before_state jsonb, ev jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE next_state jsonb; a text; mode text; seq text; allowed boolean; suitable boolean; mock boolean;
BEGIN
 IF (before_state->'rejected'='false'::jsonb
 AND jsonb_typeof(before_state->'image') IN ('null','object')
 AND jsonb_typeof(before_state->'image_compatible')='boolean'
 AND before_state->'dispatch_authorized'='false'::jsonb AND before_state->'publishable'='false'::jsonb
 AND ev->'binding'=before_state->'binding' AND ev->'text'=before_state->'text'
 AND ev->'image'=before_state->'image' AND ev->'expected_seq'=before_state->'seq'
 AND ev->>'producer'='postmill' AND ev->'request_id'='null'::jsonb
 AND ev->'revision_content'='null'::jsonb) IS NOT TRUE THEN RETURN NULL; END IF;
 seq:=before_state->>'seq';
 IF seq IS NULL OR seq !~ '^(0|[1-9][0-9]{0,18})$' THEN RETURN NULL; END IF;
 IF seq::numeric>=9223372036854775807 THEN RETURN NULL; END IF;
 a:=ev->>'action'; mode:=before_state->>'image_mode';
 IF (mode IN ('automatic','after_text_approval','manual','disabled')
 AND jsonb_typeof(ev->'feedback')='string'
 AND ((a IN ('request_text_changes','request_image_changes') AND ev->>'feedback' ~ '[^[:space:]]')
   OR (a NOT IN ('request_text_changes','request_image_changes') AND ev->>'feedback'=''))) IS NOT TRUE THEN RETURN NULL; END IF;
 mock:=(before_state->'binding'->>'org_id'='org-modes'
  AND before_state->'binding'->>'integration_id' LIKE 'mock-review-%'
  AND before_state->'binding'->'is_test'='true'::jsonb AND mode<>'disabled') IS TRUE;
 IF (before_state->'image'<>'null'::jsonb OR a IN ('request_image_changes','confirm_image_reuse','approve_final'))
    AND NOT mock THEN
  -- The wire binding omits channel and campaign. Match those through the
  -- immutable receipt before permitting the same reducer for the real path.
  IF mode IS DISTINCT FROM 'after_text_approval' OR NOT EXISTS (
   SELECT 1 FROM public."EditorialDraftReceipt" d JOIN public."Post" p ON p.id=d."postId"
   WHERE p.id=before_state->'binding'->>'post_id'
     AND p."group"=before_state->'binding'->>'group_id'
     AND p."editorialTaskId"=before_state->'binding'->>'task_id'
     AND p."organizationId"=before_state->'binding'->>'org_id'
     AND p."integrationId"=before_state->'binding'->>'integration_id'
     AND p."editorialProfileRef"=before_state->'binding'->>'profile_ref'
     AND before_state->'binding'->'is_test'='true'::jsonb
     AND public.postmill_real_test_image_scope_v1(d.request->'scope',d."targetSnapshot"->>'internalId')
  ) THEN RETURN NULL; END IF;
 END IF;
 IF before_state->'image'='null'::jsonb AND before_state->'image_compatible'<>'false'::jsonb THEN RETURN NULL; END IF;
 allowed:=before_state->>'text_status'<>'changes_requested' AND mode<>'disabled'
     AND (mode<>'after_text_approval' OR before_state->>'text_status'='approved');
 suitable:=before_state->'image'<>'null'::jsonb AND before_state->'image_compatible'='true'::jsonb;
 next_state:=before_state||jsonb_build_object('seq',(seq::bigint+1)::text);
 CASE a
 WHEN 'approve_text' THEN
  IF before_state->>'text_status'<>'pending' THEN RETURN NULL; END IF;
  next_state:=next_state||jsonb_build_object('text_status','approved','final_approved',mode='disabled');
 WHEN 'request_text_changes' THEN
  IF before_state->>'text_status'='changes_requested' THEN RETURN NULL; END IF;
  next_state:=next_state||jsonb_build_object('text_status','changes_requested','text_request_id',ev->>'event_id',
   'final_approved',false,'image_intent',NULL);
 WHEN 'request_image' THEN
  IF (allowed AND NOT suitable AND before_state->'image_intent'='null'::jsonb) IS NOT TRUE THEN RETURN NULL; END IF;
  next_state:=next_state||jsonb_build_object('image_intent','event:'||(ev->>'event_id'),'final_approved',false);
 WHEN 'request_image_changes' THEN
  IF (allowed AND before_state->'image'<>'null'::jsonb AND before_state->'image_intent'='null'::jsonb) IS NOT TRUE THEN RETURN NULL; END IF;
  next_state:=next_state||jsonb_build_object('image_intent','event:'||(ev->>'event_id'),'image_compatible',false,'final_approved',false);
 WHEN 'confirm_image_reuse' THEN
  IF (allowed AND before_state->'image'<>'null'::jsonb AND NOT suitable AND before_state->'image_intent'='null'::jsonb) IS NOT TRUE THEN RETURN NULL; END IF;
  next_state:=next_state||jsonb_build_object('image_compatible',true,'final_approved',false);
 WHEN 'approve_final' THEN
  IF (mode<>'disabled' AND before_state->>'text_status'='approved' AND before_state->'final_approved'='false'::jsonb
      AND suitable AND before_state->'image_intent'='null'::jsonb) IS NOT TRUE THEN RETURN NULL; END IF;
  next_state:=next_state||jsonb_build_object('final_approved',true);
 WHEN 'reject' THEN
  next_state:=next_state||jsonb_build_object('rejected',true,'text_status','pending','text_request_id',NULL,
   'image_intent',NULL,'final_approved',false);
 ELSE RETURN NULL;
 END CASE;
 RETURN next_state;
END $fn$;

CREATE OR REPLACE FUNCTION postmill_queue_editorial_decision_internal_v2(s jsonb, task text, target text, actor text, command jsonb, live boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE verified jsonb; anchor jsonb; pid text; action text; feedback text; cmd text;
 old "EditorialDecisionOutbox"%ROWTYPE; ev jsonb; eid text; h text; created boolean:=false; confirmed jsonb; remote_status text:='unconfirmed'; ctx jsonb;
BEGIN
 IF (live IS NOT NULL AND actor IS NOT NULL AND actor ~ '^[A-Za-z0-9_.:-]{1,200}$'
  AND jsonb_typeof(command)='object' AND octet_length(command::text)<=30000
  AND command ?& ARRAY['command_id','expected_seq','action','text','image','feedback']
  AND command-ARRAY['command_id','expected_seq','action','text','image','feedback']='{}'::jsonb
  AND jsonb_typeof(command->'command_id')='string'
  AND command->>'command_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND jsonb_typeof(command->'expected_seq')='string'
  AND jsonb_typeof(command->'action')='string'
  AND jsonb_typeof(command->'feedback')='string'
  AND length(command->>'feedback')<=4000
  AND octet_length(command->>'feedback')<=16000
  AND jsonb_typeof(command->'text')='object'
  AND (jsonb_typeof(command->'image') IN ('null','object'))) IS NOT TRUE THEN
  RAISE EXCEPTION 'EDITORIAL_INVALID_DECISION' USING ERRCODE='22023'; END IF;
 IF s->>'image_mode'='after_text_approval'
 AND NOT (postmill_mock_image_review_scope_v1(s,target) OR postmill_real_test_image_scope_v1(s,target))
 THEN RAISE EXCEPTION 'EDITORIAL_REAL_IMAGE_SCOPE' USING ERRCODE='55000'; END IF;
 verified:=postmill_read_editorial_draft_v1(s,task,target);
 IF verified IS NULL THEN RAISE EXCEPTION 'EDITORIAL_DRAFT_NOT_FOUND' USING ERRCODE='55000'; END IF;
 pid:=verified->'receipt'->'binding'->>'post_id';
 SELECT snapshot INTO anchor FROM "EditorialReviewAnchor" WHERE "postId"=pid;
 IF NOT FOUND THEN RAISE EXCEPTION 'EDITORIAL_REVIEW_NOT_ACKNOWLEDGED' USING ERRCODE='55000'; END IF;
 -- A replay is historical only, returns the original envelope and never
 -- grants a second dispatch, approval, or proof of remote acceptance.
 cmd:=command->>'command_id'; action:=command->>'action'; feedback:=command->>'feedback';
 SELECT * INTO old FROM "EditorialDecisionOutbox" WHERE "postId"=pid AND "commandId"=cmd;
 IF FOUND THEN
  IF (postmill_live_image_pin_v1(pid,old.payload->'image') IS NOT NULL) IS DISTINCT FROM live THEN
   RAISE EXCEPTION 'EDITORIAL_LIVE_DECISION_ROUTE_MISMATCH' USING ERRCODE='55000'; END IF;
  IF old.payload->>'actor_id' IS DISTINCT FROM actor OR
     old.payload->>'action' IS DISTINCT FROM action OR
     old.payload->>'feedback' IS DISTINCT FROM feedback OR
     old.payload->'expected_seq' IS DISTINCT FROM command->'expected_seq' OR
     old.payload->'text' IS DISTINCT FROM command->'text' OR
     old.payload->'image' IS DISTINCT FROM command->'image' THEN
   RAISE EXCEPTION 'EDITORIAL_COMMAND_ID_CONFLICT' USING ERRCODE='55000'; END IF;
  ev:=old.payload; h:=old."payloadHash";
  SELECT outcome->>'status' INTO remote_status FROM "EditorialDecisionResult" WHERE "eventId"=old."eventId";
  remote_status:=coalesce(remote_status,'unconfirmed');
 ELSE
  confirmed:=postmill_editorial_confirmed_v1(pid);
  IF confirmed->>'status'='image_import_uncertain' THEN
   RAISE EXCEPTION 'EDITORIAL_IMAGE_IMPORT_UNRESOLVED' USING ERRCODE='55000'; END IF;
  IF confirmed->>'status'='pending' THEN
   RAISE EXCEPTION 'EDITORIAL_DECISION_AWAITING_RECONCILIATION' USING ERRCODE='55000'; END IF;
  IF confirmed->>'status'='rejected' THEN
   RAISE EXCEPTION 'EDITORIAL_DECISION_RECONCILIATION_REQUIRED' USING ERRCODE='55000'; END IF;
  anchor:=confirmed->'last_confirmed_state';
  IF (anchor->>'image_mode'='disabled' OR postmill_mock_image_review_scope_v1(s,target)
      OR postmill_real_test_image_scope_v1(s,target)) AND anchor->>'text_status'='changes_requested' THEN
   RAISE EXCEPTION 'EDITORIAL_REVISION_AWAITING_IMPORT' USING ERRCODE='55000'; END IF;
  IF command->'expected_seq' IS DISTINCT FROM anchor->'seq'
    OR command->'text' IS DISTINCT FROM anchor->'text'
    OR command->'image' IS DISTINCT FROM anchor->'image'
    OR anchor->'binding' IS DISTINCT FROM verified->'receipt'->'binding'
    OR anchor->'text' IS DISTINCT FROM verified->'receipt'->'text' THEN
   RAISE EXCEPTION 'EDITORIAL_STALE_DECISION' USING ERRCODE='55000'; END IF;
  -- Image-specific commands and image-bearing decisions are confined to
  -- the fixture or exact real live scope. Validate native metadata before queueing.
  IF action NOT IN ('approve_text','request_text_changes','reject','request_image','request_image_changes','confirm_image_reuse','approve_final')
    OR ((action IN ('request_image_changes','confirm_image_reuse','approve_final') OR anchor->'image'<>'null'::jsonb)
      AND NOT (postmill_mock_image_review_scope_v1(s,target)
        OR (live AND postmill_real_test_image_scope_v1(s,target)))) THEN
   RAISE EXCEPTION 'EDITORIAL_ACTION_BLOCKED' USING ERRCODE='55000'; END IF;
  IF live THEN
   ctx:=postmill_live_image_context_v1(s->>'org_id',pid,task,target);
   IF ctx IS NULL OR ctx->>'status' IS DISTINCT FROM 'idle'
     OR ctx->'state' IS DISTINCT FROM anchor OR postmill_live_image_pin_v1(pid,anchor->'image') IS NULL
   THEN RAISE EXCEPTION 'EDITORIAL_LIVE_DECISION_SCOPE' USING ERRCODE='55000'; END IF;
  ELSE
   IF EXISTS(SELECT 1 FROM "EditorialImageImport" a JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
      WHERE a."postId"=pid AND a.proof->'manifest'->0->>'mime'='image/jpeg')
   THEN RAISE EXCEPTION 'EDITORIAL_LIVE_DECISION_ROUTE_MISMATCH' USING ERRCODE='55000'; END IF;
   IF anchor->'image'<>'null'::jsonb AND
     jsonb_typeof(postmill_mock_image_context_v1(s->>'org_id',pid,task,target)->'media') IS DISTINCT FROM 'object'
   THEN RAISE EXCEPTION 'EDITORIAL_IMAGE_MEDIA_MISMATCH' USING ERRCODE='55000'; END IF;
  END IF;
  IF (action IN ('request_text_changes','request_image_changes') AND feedback !~ '[^[:space:]]')
    OR (action NOT IN ('request_text_changes','request_image_changes') AND feedback<>'') THEN
   RAISE EXCEPTION 'EDITORIAL_FEEDBACK_INVALID' USING ERRCODE='22023'; END IF;
  eid:=gen_random_uuid()::text;
  ev:=jsonb_build_object('schema_version',1,'event_id',eid,'producer','postmill','actor_id',actor,
    'occurred_at',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'binding',anchor->'binding','expected_seq',anchor->'seq','action',action,
    'text',anchor->'text','image',anchor->'image','feedback',feedback,
    'request_id',NULL,'revision_content',NULL);
  IF postmill_editorial_next_state_v1(anchor,ev) IS NULL THEN
   RAISE EXCEPTION 'EDITORIAL_ACTION_BLOCKED' USING ERRCODE='55000'; END IF;
  h:=encode(sha256(convert_to(ev::text,'UTF8')),'hex');
  INSERT INTO "EditorialDecisionOutbox"("eventId","postId","commandId","expectedSeq",payload,"payloadHash")
   VALUES(eid,pid,cmd,anchor->>'seq',ev,h);
  created:=true;
 END IF;
 RETURN jsonb_build_object('newly_queued',created,'replay',NOT created,'event',ev,'payload_sha256',h,
  'remote_status',remote_status,'dispatch_authorized',false,'publishable',false);
END $fn$;

CREATE OR REPLACE FUNCTION postmill_import_editorial_revision_internal_v2(s jsonb, task text, target text,
 req text, digest text, p jsonb, pin jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE verified jsonb; pid text; review jsonb; before_state jsonb; after_state jsonb;
 ev jsonb; body jsonb; newref jsonb; seq bigint; rev integer;
 prior "EditorialDecisionOutbox"%ROWTYPE; previous_proof jsonb; h text;
 receipt jsonb; part jsonb; revision_title text; live boolean:=pin IS NOT NULL; ctx jsonb;
BEGIN
 IF (s->'is_test'='true'::jsonb AND (s->>'image_mode'='disabled' OR postmill_mock_image_review_scope_v1(s,target)
      OR postmill_real_test_image_scope_v1(s,target))
   AND target='max:-73052031470103'
   AND req ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   AND digest ~ '^[0-9a-f]{64}$'
   AND jsonb_typeof(p)='object' AND octet_length(p::text)<=100000
   AND p ?& ARRAY['install_event_id','install_payload_sha256','install_event','state','publishable','dispatch_authorized']
   AND p-ARRAY['install_event_id','install_payload_sha256','install_event','state','publishable','dispatch_authorized']='{}'::jsonb
   AND p->'publishable'='false'::jsonb AND p->'dispatch_authorized'='false'::jsonb
   AND jsonb_typeof(p->'install_event_id')='string' AND length(p->>'install_event_id') BETWEEN 1 AND 200
   AND p->>'install_payload_sha256' ~ '^[0-9a-f]{64}$') IS NOT TRUE
 THEN RAISE EXCEPTION 'EDITORIAL_REVISION_INVALID' USING ERRCODE='22023'; END IF;
 verified:=postmill_read_editorial_draft_v1(s,task,target);
 IF verified IS NULL THEN RAISE EXCEPTION 'EDITORIAL_DRAFT_NOT_FOUND' USING ERRCODE='55000'; END IF;
 pid:=verified->'receipt'->'binding'->>'post_id';
 SELECT * INTO prior FROM "EditorialDecisionOutbox" WHERE "eventId"=req AND "postId"=pid;
 IF NOT FOUND OR prior."payloadHash" IS DISTINCT FROM digest
    OR prior.payload->>'action' IS DISTINCT FROM 'request_text_changes'
 THEN RAISE EXCEPTION 'EDITORIAL_REVISION_REQUEST_MISMATCH' USING ERRCODE='55000'; END IF;
 IF live THEN
  IF postmill_live_image_pin_v1(pid,prior.payload->'image') IS DISTINCT FROM pin
     OR NOT (postmill_mock_image_review_scope_v1(s,target) OR postmill_real_test_image_scope_v1(s,target))
  THEN RAISE EXCEPTION 'EDITORIAL_LIVE_REVISION_PIN_MISMATCH' USING ERRCODE='55000'; END IF;
 ELSIF EXISTS(SELECT 1 FROM "EditorialImageImport" a JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
      WHERE a."postId"=pid AND a.proof->'manifest'->0->>'mime'='image/jpeg')
 THEN RAISE EXCEPTION 'EDITORIAL_LIVE_REVISION_ROUTE_MISMATCH' USING ERRCODE='55000'; END IF;
 SELECT outcome INTO receipt FROM "EditorialDecisionResult" WHERE "eventId"=req;
 IF NOT FOUND OR receipt->>'status' IS DISTINCT FROM 'accepted'
 THEN RAISE EXCEPTION 'EDITORIAL_REVISION_REQUEST_UNCONFIRMED' USING ERRCODE='55000'; END IF;
 SELECT proof INTO previous_proof FROM "EditorialTextRevision" WHERE "requestEventId"=req;
 IF FOUND THEN
  IF previous_proof IS DISTINCT FROM p THEN RAISE EXCEPTION 'EDITORIAL_REVISION_PROOF_CONFLICT' USING ERRCODE='55000'; END IF;
  RETURN jsonb_build_object('installed',false,'state',p->'state','publishable',false,'dispatch_authorized',false);
 END IF;
 review:=postmill_editorial_confirmed_v1(pid); before_state:=review->'last_confirmed_state';
 IF (review->>'status'='idle' AND review->>'latest_event_id'=req
   AND receipt->'state'=before_state AND before_state->>'text_status'='changes_requested'
   AND before_state->>'text_request_id'=req AND before_state->'text'=verified->'receipt'->'text'
   AND before_state->'binding'=verified->'receipt'->'binding'
   AND before_state->>'image_mode'=s->>'image_mode'
   AND (before_state->'image'='null'::jsonb OR postmill_mock_image_review_scope_v1(s,target)
      OR postmill_real_test_image_scope_v1(s,target))
   AND before_state->'final_approved'='false'::jsonb AND before_state->'rejected'='false'::jsonb
   AND NOT EXISTS(SELECT 1 FROM "EditorialRelease" WHERE "sourcePostId"=pid)) IS NOT TRUE
 THEN RAISE EXCEPTION 'EDITORIAL_REVISION_NOT_PENDING' USING ERRCODE='55000'; END IF;
 IF live THEN
  ctx:=postmill_live_image_context_v1(s->>'org_id',pid,task,target);
  IF ctx IS NULL OR ctx->>'status' IS DISTINCT FROM 'idle'
    OR ctx->'state' IS DISTINCT FROM before_state
    OR postmill_live_image_pin_v1(pid,before_state->'image') IS DISTINCT FROM pin
  THEN RAISE EXCEPTION 'EDITORIAL_LIVE_REVISION_PIN_MISMATCH' USING ERRCODE='55000'; END IF;
 ELSIF before_state->'image'<>'null'::jsonb AND jsonb_typeof(postmill_mock_image_context_v1(s->>'org_id',pid,task,target)->'media') IS DISTINCT FROM 'object' THEN
  RAISE EXCEPTION 'EDITORIAL_IMAGE_MEDIA_MISMATCH' USING ERRCODE='55000'; END IF;
 ev:=p->'install_event'; body:=ev->'revision_content';
 IF (jsonb_typeof(ev)='object'
   AND ev ?& ARRAY['schema_version','event_id','producer','actor_id','occurred_at','binding','expected_seq','action','text','image','feedback','request_id','revision_content']
   AND ev-ARRAY['schema_version','event_id','producer','actor_id','occurred_at','binding','expected_seq','action','text','image','feedback','request_id','revision_content']='{}'::jsonb
   AND ev->'schema_version'='1'::jsonb AND ev->>'event_id'=p->>'install_event_id'
   AND ev->>'producer'='operator' AND ev->>'action'='install_text'
   AND jsonb_typeof(ev->'actor_id')='string' AND ev->>'actor_id' ~ '[^[:space:]]' AND length(ev->>'actor_id')<=200
   AND ev->>'occurred_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$'
   AND ev->>'feedback'='' AND ev->>'request_id'=req
   AND ev->'expected_seq'=before_state->'seq'
   AND ev->'binding'=before_state->'binding' AND ev->'text'=before_state->'text' AND ev->'image'=before_state->'image'
   AND p->>'install_payload_sha256'=encode(sha256(convert_to(ev::text,'UTF8')),'hex')
   AND jsonb_typeof(body)='object' AND body ?& ARRAY['title','parts']
   AND body-ARRAY['title','parts']='{}'::jsonb
   AND jsonb_typeof(body->'title')='string' AND jsonb_typeof(body->'parts')='array') IS NOT TRUE
 THEN RAISE EXCEPTION 'EDITORIAL_REVISION_PROOF_INVALID' USING ERRCODE='22023'; END IF;
 revision_title:=body->>'title';
 IF revision_title<>btrim(revision_title) OR revision_title !~ '[^[:space:]]' OR length(revision_title)>160 OR revision_title ~ '[[:cntrl:]]'
    OR jsonb_array_length(body->'parts')<>3
    OR length(revision_title||E'\n\n'||(body->'parts'->>0))>4000
    OR revision_title ~ '[<>]' OR position('────────────────────────' in revision_title)>0
 THEN RAISE EXCEPTION 'EDITORIAL_REVISION_CONTENT_INVALID' USING ERRCODE='22023'; END IF;
 FOR part IN SELECT value FROM jsonb_array_elements(body->'parts') LOOP
  IF (jsonb_typeof(part)='string' AND (part#>>'{}') ~ '[^[:space:]]'
    AND length(part#>>'{}')<=4000 AND (part#>>'{}') !~ '[<>]'
    AND position('────────────────────────' in (part#>>'{}'))=0) IS NOT TRUE
  THEN RAISE EXCEPTION 'EDITORIAL_REVISION_CONTENT_INVALID' USING ERRCODE='22023'; END IF;
 END LOOP;
 seq:=(before_state->>'seq')::bigint;
 rev:=(before_state->'text'->>'revision')::int;
 IF seq=9223372036854775807 OR rev=2147483647 THEN
  RAISE EXCEPTION 'EDITORIAL_REVISION_LIMIT' USING ERRCODE='55000'; END IF;
 rev:=rev+1;
 newref:=jsonb_build_object('revision',rev,'sha256',encode(sha256(convert_to(body::text,'UTF8')),'hex'));
 after_state:=before_state||jsonb_build_object('seq',(seq+1)::text,'text',newref,
   'text_status','pending','text_request_id',NULL,'image_intent',CASE WHEN before_state->'image'='null'::jsonb
    AND before_state->>'image_mode' IN ('automatic','after_text_approval') THEN 'initial:'||rev::text END,
   'image_compatible',false,'final_approved',false);
 IF p->'state' IS DISTINCT FROM after_state THEN
  RAISE EXCEPTION 'EDITORIAL_REVISION_STATE_MISMATCH' USING ERRCODE='55000'; END IF;
 h:=encode(sha256(convert_to(p::text,'UTF8')),'hex');
 INSERT INTO "EditorialTextRevision"("requestEventId","postId",revision,"installEventId",proof,"proofHash")
 VALUES(req,pid,rev,p->>'install_event_id',p,h);
 UPDATE "Post" SET content=revision_title||E'\n\n'||(body->'parts'->>0),
   settings=jsonb_build_object('__type','max','mode','story','continuationText',
       (body->'parts'->>1)||E'\n────────────────────────\n'||(body->'parts'->>2))::text,
   "updatedAt"=now() WHERE id=pid AND state='DRAFT';
 IF NOT FOUND THEN RAISE EXCEPTION 'EDITORIAL_REVISION_NATIVE_MISMATCH' USING ERRCODE='55000'; END IF;
 verified:=postmill_read_editorial_draft_v1(s,task,target);
 IF verified IS NULL OR verified->'receipt'->'text' IS DISTINCT FROM newref
    OR postmill_editorial_confirmed_v1(pid)->'last_confirmed_state' IS DISTINCT FROM after_state
 THEN RAISE EXCEPTION 'EDITORIAL_REVISION_NATIVE_MISMATCH' USING ERRCODE='55000'; END IF;
 RETURN jsonb_build_object('installed',true,'state',after_state,'publishable',false,'dispatch_authorized',false);
END $fn$;

CREATE OR REPLACE FUNCTION public.postmill_release_live_editorial_story_v1(
 org text, pid text, task text, target text, actor text, command jsonb,
 expected_state jsonb, expected_pin jsonb, verified_bytes bytea
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE
 v jsonb; review jsonb; confirmed jsonb; receipt jsonb; s jsonb;
 ctx jsonb; media jsonb; frozen_settings jsonb; manifest_ref jsonb;
 src public."Post"%ROWTYPE; i public."Integration"%ROWTYPE; prior public."EditorialRelease"%ROWTYPE;
 pubid text; timeutc timestamp(3); at_instant timestamptz;
 cmd text; action text; requested_at text; times jsonb; current_target jsonb;
 utc_minute int; created_at timestamptz:=clock_timestamp();
BEGIN
 -- The setting is a trusted server transaction gate, not an authorization
 -- boundary against a database principal that can set custom GUCs. No
 -- runtime writer is registered until the worker and human gates qualify.
 IF current_setting('postmill.editorial_live_release_enabled',true) IS DISTINCT FROM 'on'
 OR target IS DISTINCT FROM 'max:-73052031470103' THEN
  RAISE EXCEPTION 'EDITORIAL_LIVE_RELEASE_DISABLED' USING ERRCODE='55000';
 END IF;
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'EDITORIAL_REQUIRES_READ_COMMITTED' USING ERRCODE='25000';
 END IF;
 IF (org ~ '^[A-Za-z0-9_.:-]{1,200}$'
  AND pid ~ '^[0-9a-f]{32}$'
  AND task ~ '^[1-9][0-9]{0,18}$'
  AND (length(task)<19 OR task<='9223372036854775807')
  AND length(target) BETWEEN 1 AND 200
  AND actor ~ '^[A-Za-z0-9_.:-]{1,200}$'
  AND jsonb_typeof(command)='object' AND octet_length(command::text)<=1000
  AND command ?& ARRAY['command_id','action','publish_at']
  AND command-ARRAY['command_id','action','publish_at']='{}'::jsonb
  AND jsonb_typeof(command->'command_id')='string'
  AND command->>'command_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND command->>'action' IN ('publish_now','queue')
  AND ((command->>'action'='publish_now' AND command->'publish_at'='null'::jsonb)
    OR (command->>'action'='queue' AND jsonb_typeof(command->'publish_at')='string'
     AND command->>'publish_at' ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:00([.]000)?Z$'))
 ) IS NOT TRUE THEN
  RAISE EXCEPTION 'EDITORIAL_RELEASE_INVALID' USING ERRCODE='22023';
 END IF;
 cmd:=command->>'command_id'; action:=command->>'action';
 requested_at:=command->>'publish_at';

 -- Consistent lock order with the 06A/06B editor boundary; channel lock also
 -- serializes concurrent editorial release reservations for this integration.
 PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(org,task)::text,0));
 v:=postmill_read_editorial_human_v1(org,pid,task,target);
 IF v IS NULL THEN RETURN NULL; END IF;

 ctx:=postmill_live_image_context_v1(org,pid,task,target);
 IF ctx IS NULL OR ctx->>'status' IS DISTINCT FROM 'idle'
 OR ctx->'state' IS DISTINCT FROM expected_state
 OR jsonb_typeof(ctx->'media') IS DISTINCT FROM 'object'
 OR expected_pin IS NULL
 OR postmill_live_image_pin_v1(pid,expected_state->'image') IS DISTINCT FROM expected_pin
 OR verified_bytes IS NULL OR octet_length(verified_bytes) NOT BETWEEN 4 AND 8388608
 THEN RAISE EXCEPTION 'EDITORIAL_LIVE_RELEASE_IMAGE_MISMATCH' USING ERRCODE='55000'; END IF;
 IF action<>'queue' AND public.postmill_real_test_image_scope_v1(ctx->'scope',target) THEN
  RAISE EXCEPTION 'EDITORIAL_LIVE_RELEASE_QUEUE_ONLY' USING ERRCODE='22023';
 END IF;
 media:=ctx->'media';
 IF media->>'sha256' IS DISTINCT FROM encode(sha256(verified_bytes),'hex')
 OR media->'size_bytes' IS DISTINCT FROM to_jsonb(octet_length(verified_bytes))
 OR media->>'mime' IS DISTINCT FROM 'image/jpeg'
 THEN RAISE EXCEPTION 'EDITORIAL_LIVE_RELEASE_IMAGE_MISMATCH' USING ERRCODE='55000'; END IF;
 SELECT a.proof->'manifest' INTO manifest_ref
 FROM "EditorialImageImport" a JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
 WHERE a."postId"=pid AND b."fileId"=media->>'file_id'
 AND a.proof->'state'->'image'=expected_state->'image';
 IF NOT FOUND OR encode(sha256(convert_to(manifest_ref::text,'UTF8')),'hex') IS DISTINCT FROM expected_state->'image'->>'sha256'
 THEN RAISE EXCEPTION 'EDITORIAL_LIVE_RELEASE_IMAGE_MISMATCH' USING ERRCODE='55000'; END IF;

 SELECT * INTO prior FROM public."EditorialRelease" r WHERE r."sourcePostId"=pid;
 IF FOUND THEN
  -- The original release is the only valid result; a retry never creates a
  -- second publication or another dispatch even after a lost HTTP response.
  IF prior."commandId" IS DISTINCT FROM cmd
    OR prior.mode IS DISTINCT FROM action
    OR prior."actorId" IS DISTINCT FROM actor
    OR prior."confirmedSeq" IS DISTINCT FROM expected_state->>'seq'
    OR (action='queue' AND
        to_char(prior."publishAt",'YYYY-MM-DD"T"HH24:MI:SS"Z"') IS DISTINCT FROM
        regexp_replace(requested_at,'[.]000Z$','Z')) THEN
   RAISE EXCEPTION 'EDITORIAL_RELEASE_ALREADY_EXISTS' USING ERRCODE='55000';
  END IF;
  RETURN jsonb_build_object('created',false,'source_post_id',pid,
   'publication_post_id',prior."publicationPostId",'mode',prior.mode,
   'publish_at',to_char(prior."publishAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'status','already_recorded','publishable',false,'dispatch_authorized',false);
 END IF;

 review:=v->'review'; confirmed:=review->'last_confirmed_state';
 receipt:=v->'receipt';
 IF (v->'review_acknowledged'='true'::jsonb
  AND review->>'status'='idle'
  AND confirmed->'binding'=receipt->'binding'
  AND confirmed->'text'=receipt->'text'
  AND confirmed->>'text_status'='approved'
  AND confirmed->'final_approved'='true'::jsonb
  AND confirmed->'rejected'='false'::jsonb
  AND confirmed=expected_state
  AND confirmed->>'image_mode' IN ('automatic','manual','after_text_approval')
  AND jsonb_typeof(confirmed->'image')='object'
  AND confirmed->'image_compatible'='true'::jsonb
  AND confirmed->'image_intent'='null'::jsonb
  AND confirmed->'text_request_id'='null'::jsonb
  AND confirmed->'image'->'revision'=media->'revision'
  AND confirmed->'dispatch_authorized'='false'::jsonb
  AND confirmed->'publishable'='false'::jsonb
  AND confirmed->>'seq' ~ '^[1-9][0-9]{0,18}$'
  AND EXISTS(
   SELECT 1 FROM public."EditorialDecisionOutbox" o
   JOIN public."EditorialDecisionResult" r ON r."eventId"=o."eventId"
   WHERE o."postId"=pid AND o."eventId"=review->>'latest_event_id'
    AND o.payload->>'action'='approve_final'
    AND o.payload->'text'=confirmed->'text' AND o.payload->'image'=confirmed->'image'
    AND r.outcome->>'status'='accepted'
    AND r.outcome->'state'=confirmed
  )) IS NOT TRUE THEN
  RAISE EXCEPTION 'EDITORIAL_RELEASE_NOT_APPROVED' USING ERRCODE='55000';
 END IF;

 SELECT * INTO src FROM public."Post" WHERE id=pid AND "organizationId"=org FOR SHARE;
 IF NOT FOUND OR src.state<>'DRAFT' OR src."editorialTaskId" IS DISTINCT FROM task THEN
  RAISE EXCEPTION 'EDITORIAL_RELEASE_SOURCE_CHANGED' USING ERRCODE='55000';
 END IF;
 SELECT * INTO i FROM public."Integration" WHERE id=src."integrationId"
  AND "organizationId"=org AND "internalId"=target AND "providerIdentifier"='max'
  AND NOT disabled AND NOT "refreshNeeded" AND NOT "inBetweenSteps"
  AND "deletedAt" IS NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'EDITORIAL_RELEASE_TARGET_CHANGED' USING ERRCODE='55000'; END IF;
 current_target:=postmill_check_editorial_target_v1(
  (SELECT r.request->'scope' FROM public."EditorialDraftReceipt" r WHERE r."postId"=pid),target);
 IF current_target IS DISTINCT FROM
   (SELECT r."targetSnapshot" FROM public."EditorialDraftReceipt" r WHERE r."postId"=pid) THEN
  RAISE EXCEPTION 'EDITORIAL_RELEASE_TARGET_CHANGED' USING ERRCODE='55000';
 END IF;

 PERFORM pg_advisory_xact_lock(hashtextextended(
   jsonb_build_array('editorial-release-channel',org,i.id)::text,0));
 IF action='publish_now' THEN
  timeutc:=(created_at AT TIME ZONE 'UTC')::timestamp(3);
 ELSE
  -- Explicit operator-chosen preview time must still be a future, configured
  -- UTC slot on this exact channel; preview alone is not reservation.
  BEGIN
   at_instant:=requested_at::timestamptz;
  EXCEPTION WHEN OTHERS THEN
   RAISE EXCEPTION 'EDITORIAL_RELEASE_INVALID_TIME' USING ERRCODE='22023';
  END;
  timeutc:=(at_instant AT TIME ZONE 'UTC')::timestamp(3);
  IF at_instant <= clock_timestamp() + interval '10 seconds'
    OR timeutc > (clock_timestamp() AT TIME ZONE 'UTC') + interval '366 days' THEN
   RAISE EXCEPTION 'EDITORIAL_RELEASE_INVALID_TIME' USING ERRCODE='22023';
  END IF;
  BEGIN
    times:=i."postingTimes"::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'EDITORIAL_RELEASE_INVALID_GRID' USING ERRCODE='22023';
  END;
  utc_minute:=extract(hour from timeutc)::int*60+extract(minute from timeutc)::int;
  IF (jsonb_typeof(times)='array' AND EXISTS(
     SELECT 1 FROM jsonb_array_elements(times) x
     WHERE x->>'time'=utc_minute::text
  )) IS NOT TRUE THEN
   RAISE EXCEPTION 'EDITORIAL_RELEASE_NOT_IN_GRID' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM public."Post" p WHERE p."organizationId"=org
   AND p."integrationId"=i.id AND p."publishDate"=timeutc
   AND p."deletedAt" IS NULL AND p.state IN ('QUEUE','PUBLISHING')) THEN
   RAISE EXCEPTION 'EDITORIAL_RELEASE_SLOT_OCCUPIED' USING ERRCODE='55000';
  END IF;
 END IF;

 -- StoryGo photos use native settings, not Post.image, which must remain
 -- empty for story mode. The source stays byte-for-byte unchanged.
 IF src.image IS DISTINCT FROM '[]'
 OR jsonb_typeof(src.settings::jsonb) IS DISTINCT FROM 'object'
 OR src.settings::jsonb ?| ARRAY['storyImageId','storyImageSha256','__gateway','__maxMedia']
 THEN RAISE EXCEPTION 'EDITORIAL_LIVE_RELEASE_SOURCE_CHANGED' USING ERRCODE='55000'; END IF;
 frozen_settings:=src.settings::jsonb||jsonb_build_object(
   'storyImageId',media->>'file_id','storyImageSha256',media->>'sha256');
 pubid:=replace(gen_random_uuid()::text,'-','');
 INSERT INTO public."Post"(
   id,"organizationId","integrationId","campaignId","group",state,
   "publishDate",content,settings,image,"creationMethod","updatedAt",
   "approvalStatus","approvedById","approvedAt","maxScheduleRevision","maxTarget"
 ) VALUES(
   pubid,org,i.id,src."campaignId",'edx-release-'||pubid,'QUEUE',
   timeutc,src.content,frozen_settings::text,'[]','API',now(),
   'approved',actor,now(),1,
   jsonb_build_object(
    'integrationId',i.id,'internalId',i."internalId",
    'providerConfigId',i."providerConfigId",
    'version',coalesce(i."providerVersion",'v1'),
    'tokenHash',current_target->>'tokenHash')
 );
 INSERT INTO public."EditorialRelease"(
   "sourcePostId","publicationPostId","commandId",mode,
   "publishAt","actorId","confirmedSeq"
 ) VALUES(pid,pubid,cmd,action,timeutc,actor,confirmed->>'seq');
 RETURN jsonb_build_object('created',true,'source_post_id',pid,
  'publication_post_id',pubid,'mode',action,
  'publish_at',to_char(timeutc,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'status','recorded','publishable',false,'dispatch_authorized',false,
  'provider_version',coalesce(i."providerVersion",'v1'));
END $fn$;

CREATE OR REPLACE FUNCTION public.postmill_read_live_release_photo_v1(org text,pub text,occ text,started boolean DEFAULT false,operation text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE r "EditorialRelease"%ROWTYPE; src "Post"%ROWTYPE; dst "Post"%ROWTYPE;
 o "MaxDeliveryOccurrence"%ROWTYPE; journal "MaxDeliveryAttempt"%ROWTYPE; ctx jsonb; st jsonb; media jsonb; pin jsonb;
 integ "Integration"%ROWTYPE; target constant text:='max:-73052031470103';
BEGIN
 IF current_setting('postmill.editorial_live_release_worker_enabled',true) IS DISTINCT FROM 'on'
 OR (pub ~ '^[0-9a-f]{32}$' AND occ ~ '^max_[0-9a-f]{64}$' AND started IS NOT NULL
 AND ((NOT started AND operation IS NULL) OR (started AND operation IS NOT NULL))) IS NOT TRUE
 THEN RETURN NULL; END IF;
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'EDITORIAL_REQUIRES_READ_COMMITTED' USING ERRCODE='25000'; END IF;
 SELECT * INTO r FROM "EditorialRelease" WHERE "publicationPostId"=pub;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO src FROM "Post" WHERE id=r."sourcePostId" AND "organizationId"=org;
 IF NOT FOUND OR src."editorialTaskId" IS NULL THEN RETURN NULL; END IF;
 -- Separate READ COMMITTED query, never under the worker's Post row lock.
 ctx:=postmill_live_image_context_v1(org,src.id,src."editorialTaskId",target);
 IF ctx IS NULL OR ctx->>'status' IS DISTINCT FROM 'idle' THEN RETURN NULL; END IF;
 st:=ctx->'state'; media:=ctx->'media'; pin:=postmill_live_image_pin_v1(src.id,st->'image');
 IF (st->>'seq'=r."confirmedSeq" AND st->'final_approved'='true'::jsonb
 AND st->'rejected'='false'::jsonb AND st->'image_compatible'='true'::jsonb
 AND st->>'text_status'='approved' AND st->'image_intent'='null'::jsonb
 AND st->'text_request_id'='null'::jsonb AND pin IS NOT NULL
 AND jsonb_typeof(media)='object') IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT * INTO dst FROM "Post" WHERE id=pub AND "organizationId"=org;
 IF NOT FOUND OR (dst.state=CASE WHEN started THEN 'PUBLISHING'::"State" ELSE 'QUEUE'::"State" END AND dst."deletedAt" IS NULL
 AND dst."editorialTaskId" IS NULL AND dst."editorialProfileRef" IS NULL
 AND dst."integrationId"=src."integrationId" AND dst."campaignId"=src."campaignId"
 AND dst."parentPostId" IS NULL AND dst."intervalInDays" IS NULL
 AND dst."publishDate"=r."publishAt" AND dst."maxScheduleRevision"=1
 AND dst."approvalStatus"='approved' AND dst."approvedById"=r."actorId"
 AND dst.content=src.content AND dst.image='[]'
 AND dst.settings::jsonb=(src.settings::jsonb||jsonb_build_object(
  'storyImageId',media->>'file_id','storyImageSha256',media->>'sha256'))
 AND NOT EXISTS(SELECT 1 FROM "Post" child WHERE child."parentPostId"=dst.id)) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT * INTO integ FROM "Integration" WHERE id=dst."integrationId" AND "organizationId"=org
 AND "internalId"=target AND "providerIdentifier"='max' AND NOT disabled
 AND NOT "refreshNeeded" AND NOT "inBetweenSteps" AND "deletedAt" IS NULL;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF dst."maxTarget" IS DISTINCT FROM jsonb_build_object(
  'integrationId',integ.id,'internalId',integ."internalId",
  'providerConfigId',integ."providerConfigId",'version',coalesce(integ."providerVersion",'v1'),
  'tokenHash',postmill_check_editorial_target_v1(ctx->'scope',target)->>'tokenHash')
 THEN RETURN NULL; END IF;
 SELECT * INTO o FROM "MaxDeliveryOccurrence" WHERE id=occ AND "postId"=pub AND "organizationId"=org;
 IF NOT FOUND OR (o.state=CASE WHEN started THEN 'STARTED' ELSE 'READY' END AND o.attempt=CASE WHEN started THEN 1 ELSE 0 END AND o."parentId" IS NULL
 AND o."scheduledAt"=dst."publishDate"
 AND o."scheduledAt"<=clock_timestamp() AND o.fingerprint ~ '^[0-9a-f]{64}$') IS NOT TRUE
 THEN RETURN NULL; END IF;
 IF started THEN
  SELECT * INTO journal FROM "MaxDeliveryAttempt" WHERE "occurrenceId"=occ AND number=1;
  IF NOT FOUND OR (journal.state='STARTED'
   AND operation ~ '^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
   AND journal.target->>'storygoOperationId'=operation
   AND journal.target->>'storyPhotoSha256'=media->>'sha256'
   AND journal.target->>'content'=dst.content
   AND journal.target->>'textSha256'=encode(sha256(convert_to(dst.content,'UTF8')),'hex')
   AND journal.target->>'integrationId'=integ.id
   AND journal.target->>'chatId'=target
   AND journal.target->>'version'=coalesce(integ."providerVersion",'v1')
   AND journal.target->'providerConfigId'=coalesce(to_jsonb(integ."providerConfigId"),'null'::jsonb)
   AND journal.target->>'tokenHash'=dst."maxTarget"->>'tokenHash'
   AND dst."maxDelivery"=jsonb_build_object('occurrenceId',occ,'state','STARTED','attempt',1)
   AND (SELECT count(*) FROM "MaxDeliveryAttempt" WHERE "occurrenceId"=occ)=1
  ) IS NOT TRUE THEN RETURN NULL; END IF;
 END IF;
 -- Fingerprint equality remains the existing native begin() responsibility.
 RETURN jsonb_build_object('publication_post_id',pub,'source_post_id',src.id,
  'occurrence_id',occ,'attempt',1,'confirmed_seq',r."confirmedSeq",
  'target',target,'fingerprint',o.fingerprint,'request',jsonb_build_object('org_id',org,'task_id',src."editorialTaskId",
    'channel_id',ctx->'scope'->>'channel_id','state',st),
  'pin',pin,'media',media,'dispatch_authorized',false,'publishable',false);
END $fn$;

CREATE OR REPLACE FUNCTION postmill_reserve_editorial_recovery_v1(
  s jsonb, task text, target text, eid text, digest text
) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE pending jsonb; first_at timestamp; last_at timestamp; attempts int;
BEGIN
 IF s->>'image_mode'='after_text_approval' AND NOT postmill_mock_image_review_scope_v1(s,target)
 THEN RETURN false; END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'EDITORIAL_REQUIRES_READ_COMMITTED' USING ERRCODE='25000';
  END IF;
  IF eid IS NULL OR eid !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR digest IS NULL OR digest !~ '^[0-9a-f]{64}$'
     OR s->'is_test' IS DISTINCT FROM 'true'::jsonb
     OR target IS DISTINCT FROM 'max:-73052031470103' THEN
    RAISE EXCEPTION 'EDITORIAL_RECOVERY_INVALID' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    jsonb_build_array(s->>'org_id',task)::text,0));
  pending := public.postmill_read_editorial_delivery_v1(s,task,target);
  IF pending IS NULL OR pending ? 'native_pin' THEN RETURN false; END IF;
  IF pending->>'event_id' IS DISTINCT FROM eid
     OR pending->>'payload_sha256' IS DISTINCT FROM digest THEN
    RAISE EXCEPTION 'EDITORIAL_RECOVERY_EVENT_CHANGED' USING ERRCODE='55000';
  END IF;
  SELECT "reservedAt" INTO first_at FROM "EditorialDeliveryReservation" WHERE "eventId"=eid;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT count(*)::int,max("reservedAt") INTO attempts,last_at
    FROM "EditorialDeliveryRecovery" WHERE "eventId"=eid;
  IF attempts>=2 OR greatest(first_at,coalesce(last_at,first_at)) >
       clock_timestamp()::timestamp - interval '10 minutes' THEN
    RETURN false;
  END IF;
  INSERT INTO "EditorialDeliveryRecovery"("eventId",attempt,"reservedAt")
    VALUES (eid,attempts+1,clock_timestamp()::timestamp);
  RETURN true;
END $fn$;

CREATE OR REPLACE FUNCTION postmill_read_editorial_delivery_v1(s jsonb, task text, target text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $fn$
DECLARE review jsonb; row_event "EditorialDecisionOutbox"%ROWTYPE;
 pid text; pin jsonb; ctx jsonb; envelope jsonb;
BEGIN
 IF s->>'image_mode'='after_text_approval'
 AND NOT (postmill_mock_image_review_scope_v1(s,target) OR postmill_real_test_image_scope_v1(s,target))
 THEN RAISE EXCEPTION 'EDITORIAL_REAL_IMAGE_SCOPE' USING ERRCODE='55000'; END IF;
 review:=postmill_read_editorial_review_v1(s,task,target);
 IF review IS NULL THEN RETURN NULL; END IF;
 IF review->'review'->>'status' IS DISTINCT FROM 'pending' THEN RETURN NULL; END IF;
 pid:=review->'receipt'->'binding'->>'post_id';
 SELECT o.* INTO row_event FROM "EditorialDecisionOutbox" o
 LEFT JOIN "EditorialDecisionResult" d ON d."eventId"=o."eventId"
 WHERE o."postId"=pid AND d."eventId" IS NULL
 ORDER BY o."expectedSeq"::bigint DESC LIMIT 1;
 IF NOT FOUND THEN RAISE EXCEPTION 'EDITORIAL_DELIVERY_INCONSISTENT' USING ERRCODE='55000'; END IF;
 IF row_event."eventId" IS DISTINCT FROM review->'review'->>'latest_event_id'
  OR row_event.payload->'binding' IS DISTINCT FROM review->'review'->'last_confirmed_state'->'binding'
  OR row_event.payload->>'expected_seq' IS DISTINCT FROM review->'review'->'last_confirmed_state'->>'seq'
  OR row_event.payload->'text' IS DISTINCT FROM review->'review'->'last_confirmed_state'->'text'
  OR row_event.payload->'image' IS DISTINCT FROM review->'review'->'last_confirmed_state'->'image'
  OR row_event.payload->>'producer' IS DISTINCT FROM 'postmill'
  OR row_event.payload->>'event_id' IS DISTINCT FROM row_event."eventId"
  OR row_event.payload->'binding'->>'task_id' IS DISTINCT FROM task
  OR row_event.payload->'binding'->>'org_id' IS DISTINCT FROM s->>'org_id'
  OR row_event.payload->'binding'->'is_test' IS DISTINCT FROM 'true'::jsonb
  OR row_event."payloadHash" IS DISTINCT FROM
     encode(sha256(convert_to(row_event.payload::text,'UTF8')),'hex') THEN
  RAISE EXCEPTION 'EDITORIAL_DELIVERY_INCONSISTENT' USING ERRCODE='55000';
 END IF;
 envelope:=jsonb_build_object('schema_version',1,'org_id',s->>'org_id','task_id',task,
   'event_id',row_event."eventId",'payload_sha256',row_event."payloadHash",
   'event',row_event.payload,
   'dispatch_authorized',false,'publishable',false);
 IF EXISTS(SELECT 1 FROM "EditorialImageImport" a JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
      WHERE a."postId"=pid AND a.proof->'manifest'->0->>'mime'='image/jpeg') THEN
  ctx:=postmill_live_image_context_v1(s->>'org_id',pid,task,target);
  pin:=postmill_live_image_pin_v1(pid,row_event.payload->'image');
  IF ctx IS NULL OR ctx->>'status' IS DISTINCT FROM 'pending'
     OR ctx->'state' IS DISTINCT FROM review->'review'->'last_confirmed_state' OR pin IS NULL
  THEN RAISE EXCEPTION 'EDITORIAL_LIVE_DELIVERY_INCONSISTENT' USING ERRCODE='55000'; END IF;
  envelope:=envelope||jsonb_build_object('native_pin',pin);
 END IF;
 RETURN envelope;
END $fn$;

COMMIT;
