-- Run against an isolated, fully migrated database under a distinct test app
-- login that has normal native grants, but no binding registry write privilege.
-- The database owner provisions the synthetic exact binding before this test.
-- The image bytes and remote decision response are synthetic. This tests the
-- native persistence gates and does not qualify the Engine bridge or JPEG decoder.
BEGIN;
DO $test$
DECLARE target text := 'max:-73052031470103'; task text := '9072'; post_id text;
 s jsonb := '{"org_id":"real-image-test-org","integration_id":"real-image-test-max","campaign_id":"real-image-test-campaign","channel_id":"4","profile_ref":"real-test@v1","image_mode":"after_text_approval","is_test":true}';
 content jsonb; prepared jsonb; draft jsonb; state jsonb; command jsonb; queued jsonb; pending jsonb;
 event jsonb; proof jsonb; manifest jsonb; reserved jsonb; outcome jsonb; result jsonb;
 jpeg bytea := decode('ffd8ffd9','hex'); digest text; asset jsonb; pin jsonb;
 slot text := to_char(date_trunc('day',now() AT TIME ZONE 'UTC') + interval '1 day 5 hours','YYYY-MM-DD"T"HH24:MI:SS"Z"');
BEGIN
 ASSERT NOT has_table_privilege(session_user,'public."EditorialRealTestImageBinding"','INSERT, UPDATE, DELETE, TRUNCATE');
 ASSERT public.postmill_real_test_image_scope_v1(s,target);
 ASSERT NOT public.postmill_real_test_image_scope_v1(s,'max:1');
 ASSERT NOT public.postmill_real_test_image_scope_v1(jsonb_set(s,'{channel_id}','"5"'),target);
 ASSERT NOT public.postmill_real_test_image_scope_v1(jsonb_set(s,'{org_id}','"other"'),target);
 ASSERT NOT public.postmill_real_test_image_scope_v1(jsonb_set(s,'{profile_ref}','"real-test@v2"'),target);
 ASSERT NOT public.postmill_real_test_image_scope_v1(jsonb_set(s,'{campaign_id}','"other"'),target);
 ASSERT NOT public.postmill_real_test_image_scope_v1(jsonb_set(s,'{integration_id}','"other"'),target);

 INSERT INTO "Organization"(id,name,"updatedAt") VALUES('real-image-test-org','Synthetic image test',now());
 INSERT INTO "Integration"(id,"organizationId","internalId",name,"providerIdentifier",type,token,"postingTimes")
 VALUES('real-image-test-max','real-image-test-org',target,'Synthetic image test','max','max','not-a-real-token','[{"time":300}]');
 INSERT INTO "Campaign"(id,"organizationId",name,"updatedAt")
 VALUES('real-image-test-campaign','real-image-test-org','Synthetic image test',now());
 content:=jsonb_build_object('title','Synthetic image story','parts',jsonb_build_array(repeat('a',2900),repeat('b',2900),repeat('c',2900)));
 prepared:=jsonb_build_object('schema_version',1,'task_id',task,'scope',s,'content',content,
  'text',jsonb_build_object('revision',1,'sha256',encode(sha256(convert_to(content::text,'UTF8')),'hex')),
  'firstPart',(content->>'title')||E'\n\n'||(content->'parts'->>0),
  'continuationText',(content->'parts'->>1)||E'\n────────────────────────\n'||(content->'parts'->>2));
 BEGIN
  PERFORM postmill_exchange_create_v1(jsonb_set(prepared,'{scope,channel_id}','"5"'),target);
  RAISE EXCEPTION 'wrong channel received a native DRAFT';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN ASSERT SQLERRM='EDITORIAL_REAL_IMAGE_SCOPE'; END;

 draft:=postmill_exchange_create_v1(prepared,target); post_id:=draft->'receipt'->'binding'->>'post_id';
 ASSERT draft->>'state'='DRAFT' AND draft->'created'='true'::jsonb;
 state:=jsonb_build_object('binding',draft->'receipt'->'binding','seq','0','image_mode','after_text_approval',
  'text_status','pending','text_request_id',NULL,'text',prepared->'text','image',NULL,'image_compatible',false,
  'image_intent','initial:1','rejected',false,'final_approved',false,'dispatch_authorized',false,'publishable',false);
 PERFORM postmill_anchor_editorial_review_v1(s,task,target,state);

 queued:=postmill_queue_editorial_human_v1(s->>'org_id',post_id,task,target,'test-editor',
  jsonb_build_object('command_id',gen_random_uuid()::text,'expected_seq','0','action','approve_text','feedback',''));
 pending:=postmill_read_editorial_delivery_v1(s,task,target);
 ASSERT pending->>'event_id'=queued->>'event_id' AND NOT (pending ? 'native_pin');
 PERFORM postmill_reserve_editorial_delivery_v1(s,task,target,queued->>'event_id');
 ASSERT NOT postmill_reserve_editorial_recovery_v1(s,task,target,queued->>'event_id',pending->>'payload_sha256');
 state:=postmill_editorial_next_state_v1(state,pending->'event');
 ASSERT state->>'text_status'='approved' AND state->>'image_intent'='initial:1';
 outcome:=jsonb_build_object('status','accepted','reason',NULL,'state',state,
  'publishable',false,'dispatch_authorized',false,'newly_applied',true,'replay',false);
 PERFORM postmill_import_editorial_result_v1(s,task,target,queued->>'event_id',pending->>'payload_sha256',outcome);

 digest:=encode(sha256(jpeg),'hex');
 asset:=jsonb_build_object('asset_id',gen_random_uuid()::text,'sha256',digest,'mime','image/jpeg',
  'width',1536,'height',1024,'size_bytes',octet_length(jpeg),'provider','openai',
  'model','gpt-image-2.6-flare','plan_id',gen_random_uuid()::text);
 manifest:=jsonb_build_array(asset);
 event:=jsonb_build_object('schema_version',1,'event_id','live-image:'||(asset->>'plan_id'),
  'producer','operator','actor_id','test-owner','occurred_at','2026-12-12T08:00:00Z',
  'binding',state->'binding','expected_seq',state->'seq','action','install_image',
  'text',state->'text','image',NULL,'feedback','','request_id','initial:1',
  'revision_content',jsonb_build_object('plan_id',asset->'plan_id','plan_sha256',repeat('e',64),'asset_sha256',digest));
 proof:=jsonb_build_object('channel_id','4','install_event_id',event->>'event_id','install_event',event,
  'install_payload_sha256',encode(sha256(convert_to(event::text,'UTF8')),'hex'),'manifest',manifest,
  'state',state||jsonb_build_object('seq','2','image',jsonb_build_object('revision',1,
    'sha256',encode(sha256(convert_to(manifest::text,'UTF8')),'hex')),
    'image_compatible',true,'image_intent',NULL,'final_approved',false),
  'publishable',false,'dispatch_authorized',false);
 BEGIN
  PERFORM postmill_reserve_live_image_import_v1(s->>'org_id',post_id,task,target,
   jsonb_set(proof,'{manifest,0}',asset||'{"provider":"fal","model":"fal-ai/flux/schnell","width":1152,"height":768}'::jsonb));
  RAISE EXCEPTION 'a non-OpenAI asset entered the real test route';
 EXCEPTION WHEN invalid_parameter_value THEN ASSERT SQLERRM='EDITORIAL_IMAGE_PROOF_INVALID'; END;
 reserved:=postmill_reserve_live_image_import_v1(s->>'org_id',post_id,task,target,proof);
 ASSERT reserved->>'status'='reserved';
 BEGIN
  PERFORM postmill_finish_live_image_import_v1(s->>'org_id',post_id,task,target,reserved->>'import_id',
   reserved->>'token','editorial-private:v1:'||(reserved->>'import_id')||'.jpg',repeat('f',64),octet_length(jpeg));
  RAISE EXCEPTION 'wrong private asset digest accepted';
 EXCEPTION WHEN invalid_parameter_value THEN ASSERT SQLERRM='EDITORIAL_IMAGE_STORAGE_INVALID'; END;
 result:=postmill_finish_live_image_import_v1(s->>'org_id',post_id,task,target,reserved->>'import_id',
   reserved->>'token','editorial-private:v1:'||(reserved->>'import_id')||'.jpg',digest,octet_length(jpeg));
 ASSERT result->>'status'='recorded' AND postmill_live_image_context_v1(s->>'org_id',post_id,task,target)
  ->'media'->>'sha256'=digest;

 state:=proof->'state';
 BEGIN
  PERFORM postmill_queue_editorial_live_human_v1(s->>'org_id',post_id,task,target,'test-editor',
   jsonb_build_object('command_id',gen_random_uuid()::text,'expected_seq','1','action','approve_final','feedback',''));
  RAISE EXCEPTION 'stale final approval accepted';
 EXCEPTION WHEN object_not_in_prerequisite_state THEN ASSERT SQLERRM='EDITORIAL_STALE_DECISION'; END;
 queued:=postmill_queue_editorial_live_human_v1(s->>'org_id',post_id,task,target,'test-editor',
  jsonb_build_object('command_id',gen_random_uuid()::text,'expected_seq','2','action','approve_final','feedback',''));
 pending:=postmill_read_editorial_delivery_v1(s,task,target);
 pin:=pending->'native_pin';
 ASSERT pin=jsonb_build_object('plan_id',asset->'plan_id','native_file_id',result->'file_id','asset_sha256',digest);
 ASSERT postmill_reserve_editorial_delivery_v1(s,task,target,queued->>'event_id')->'newly_reserved'='true'::jsonb;
 ASSERT postmill_reserve_editorial_delivery_v1(s,task,target,queued->>'event_id')->'newly_reserved'='false'::jsonb;
 ASSERT NOT postmill_reserve_editorial_recovery_v1(s,task,target,queued->>'event_id',pending->>'payload_sha256');
 state:=postmill_editorial_next_state_v1(state,pending->'event');
 outcome:=jsonb_build_object('status','accepted','reason',NULL,'state',state,
  'publishable',false,'dispatch_authorized',false,'newly_applied',true,'replay',false);
 PERFORM postmill_import_editorial_result_v1(s,task,target,queued->>'event_id',pending->>'payload_sha256',outcome);
 ASSERT state->'final_approved'='true'::jsonb;
 PERFORM set_config('postmill.editorial_live_release_enabled','on',true);
 BEGIN
  PERFORM postmill_release_live_editorial_story_v1(s->>'org_id',post_id,task,target,'test-editor',
   jsonb_build_object('command_id',gen_random_uuid()::text,'action','publish_now','publish_at',NULL),state,pin,jpeg);
  RAISE EXCEPTION 'immediate release accepted';
 EXCEPTION WHEN invalid_parameter_value THEN ASSERT SQLERRM='EDITORIAL_LIVE_RELEASE_QUEUE_ONLY'; END;
 command:=jsonb_build_object('command_id',gen_random_uuid()::text,'action','queue','publish_at',slot);
 result:=postmill_release_live_editorial_story_v1(s->>'org_id',post_id,task,target,'test-editor',command,state,pin,jpeg);
 ASSERT result->'created'='true'::jsonb AND result->>'publication_post_id'<>post_id;
 ASSERT postmill_release_live_editorial_story_v1(s->>'org_id',post_id,task,target,'test-editor',command,state,pin,jpeg)
   ->'created'='false'::jsonb;
 ASSERT (SELECT p.state='DRAFT' FROM "Post" p WHERE p.id=post_id);
 RAISE NOTICE 'EDITORIAL_REAL_TEST_IMAGE_NATIVE_OK';
END $test$;
ROLLBACK;
