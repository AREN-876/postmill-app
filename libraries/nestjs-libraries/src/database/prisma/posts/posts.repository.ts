import { editorialRealImageScope } from './editorial-real-image-scope';
import { maxTarget } from './max-target';
import type { EditorialScope, PreparedEditorialDraft } from './editorial-ingress';
import { MaxOccurrences } from './max-occurrences';
import { PrismaRepository, PrismaTransaction } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { Post as PostBody } from '@postmill-ai/nestjs-libraries/dtos/posts/create.post.dto';
import {
  CreationMethod,
  Post,
  Prisma,
  State,
} from '@prisma/client';
import { GetPostsDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@postmill-ai/nestjs-libraries/dtos/posts/get.posts.list.dto';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import weekOfYear from 'dayjs/plugin/weekOfYear';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import utc from 'dayjs/plugin/utc';
import { v4 as uuidv4 } from 'uuid';
import { CreateTagDto } from '@postmill-ai/nestjs-libraries/dtos/posts/create.tag.dto';
import { decryptPostIntegrationTokens } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration-token.utils';
import { isVideoPath } from '@postmill-ai/helpers/utils/video.extensions';

dayjs.extend(isoWeek);
dayjs.extend(weekOfYear);
dayjs.extend(isSameOrAfter);
dayjs.extend(utc);

@Injectable()
export class PostsRepository {
  constructor(
    private _post: PrismaRepository<'post'>,
    private _popularPosts: PrismaRepository<'popularPosts'>,
    private _comments: PrismaRepository<'comments'>,
    private _tags: PrismaRepository<'tags'>,
    private _tagsPosts: PrismaRepository<'tagsPosts'>,
    private _errors: PrismaRepository<'errors'>,
    private _socialComment: PrismaRepository<'socialComment'>,
    private _postCommentRead: PrismaRepository<'postCommentRead'>,
    private _transaction: PrismaTransaction
  ) {}

  // Inactive adapter: only a trusted, validated 06B-1 result may enter here.
  // SQL uses invoker permissions and returns a historical initial receipt.
  async createEditorialDraft(prepared: PreparedEditorialDraft) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_create_editorial_draft_v1(${JSON.stringify(prepared)}::jsonb) AS result
    `;
    return result.result;
  }

  async exchangeCreateEditorialDraft(prepared: PreparedEditorialDraft, target: string) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_exchange_create_v1(${JSON.stringify(prepared)}::jsonb, ${target}::text) AS result
    `;
    return result.result;
  }

  async exchangeInstallEditorialText(prepared: PreparedEditorialDraft, target: string) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_install_editorial_text_v1(${JSON.stringify(prepared)}::jsonb, ${target}::text) AS result
    `;
    return result.result;
  }

  async exchangeReadEditorialDraft(scope: EditorialScope, task: string, target: string) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_read_editorial_draft_v1(${JSON.stringify(scope)}::jsonb, ${task}::text, ${target}::text) AS result
    `;
    return result.result;
  }

  // Inactive persistence only; neither method authenticates its caller.
  // Remote state must come from verified Editorial authority, never a UI.
  async anchorEditorialReview(scope: EditorialScope, task: string, target: string, state: Prisma.InputJsonObject) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_anchor_editorial_review_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text, ${target}::text, ${JSON.stringify(state)}::jsonb
      ) AS result
    `;
    return result.result;
  }

  // Future human service must derive actor and scope from authenticated
  // session + server-owned mapping and enforce org RBAC/CSRF before this call.
  async queueEditorialDecision(scope: EditorialScope, task: string, target: string, actor: string, command: Prisma.InputJsonObject) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_queue_editorial_decision_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text, ${target}::text,
        ${actor}::text, ${JSON.stringify(command)}::jsonb
      ) AS result
    `;
    return result.result;
  }

  // Receipt identity must be bound by an authenticated Editorial bridge.
  // These inactive methods do not authenticate a reply or expose a route.
  async importEditorialDecisionResult(scope: EditorialScope, task: string, target: string, eventId: string, eventHash: string, reply: Prisma.InputJsonObject) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_import_editorial_result_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text, ${target}::text,
        ${eventId}::text, ${eventHash}::text, ${JSON.stringify(reply)}::jsonb
      ) AS result
    `;
    return result.result;
  }

  async readEditorialReview(scope: EditorialScope, task: string, target: string) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_read_editorial_review_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text, ${target}::text
      ) AS result
    `;
    return result.result;
  }

  // Human dashboard endpoints: source org/user is the authenticated cookie
  // session, while SQL derives scope and original target from the immutable
  // receipt and verifies the current frozen DRAFT inside the same transaction.
  async readEditorialHuman(orgId: string, postId: string, task: string, target: string) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_read_editorial_human_v1(
        ${orgId}::text, ${postId}::text, ${task}::text, ${target}::text
      ) AS result
    `;
    return row.result;
  }

  async queueEditorialHuman(orgId: string, postId: string, task: string,
    target: string, actor: string, command: { command_id: string; expected_seq: string; action: string; feedback: string }) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_queue_editorial_human_v1(
        ${orgId}::text, ${postId}::text, ${task}::text,
        ${target}::text, ${actor}::text, ${JSON.stringify(command)}::jsonb
      ) AS result
      WHERE NOT EXISTS (
        SELECT 1 FROM "EditorialDraftReceipt" d JOIN "Post" p ON p.id=d."postId"
        WHERE p.id=${postId}::text AND p."organizationId"=${orgId}::text AND p."editorialTaskId"=${task}::text
          AND d.request->'scope'->>'image_mode'='after_text_approval'
          AND NOT public.postmill_mock_image_review_scope_v1(d.request->'scope',${target}::text)
          AND d.request->'scope' IS DISTINCT FROM ${JSON.stringify(editorialRealImageScope())}::jsonb
      )
    `;
    return row?.result ?? null;
  }

  // Internal only: caller must first authenticate the editor and verify private preview.
  async queueEditorialLiveHuman(org: string, pid: string, task: string, target: string,
    actor: string, command: { command_id: string; expected_seq: string; action: string; feedback: string }) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_queue_editorial_live_human_v1(
        ${org}::text,${pid}::text,${task}::text,${target}::text,${actor}::text,${JSON.stringify(command)}::jsonb
      ) AS result
    `;
    return row.result;
  }

  async readMockImageContext(org: string, pid: string, task: string, target: string) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_mock_image_context_v1(${org}::text,${pid}::text,${task}::text,${target}::text) AS result
    `;
    return row.result;
  }

  async reserveMockImageImport(org: string, pid: string, task: string, target: string, proof: unknown) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_reserve_mock_image_import_v1(${org}::text,${pid}::text,${task}::text,
        ${target}::text,${JSON.stringify(proof)}::jsonb) AS result
    `;
    return row.result;
  }

  async finishMockImageImport(org: string, pid: string, task: string, target: string,
    importId: string, token: string, path: string, digest: string, size: number) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_finish_mock_image_import_v1(${org}::text,${pid}::text,${task}::text,
        ${target}::text,${importId}::text,${token}::text,${path}::text,${digest}::text,${size}::integer) AS result
    `;
    return row.result;
  }

  async readLiveImageContext(org: string, pid: string, task: string, target: string) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_live_image_context_v1(${org}::text,${pid}::text,${task}::text,${target}::text) AS result
    `;
    return row.result;
  }

  async reserveLiveImageImport(org: string, pid: string, task: string, target: string, proof: unknown) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_reserve_live_image_import_v1(${org}::text,${pid}::text,${task}::text,
        ${target}::text,${JSON.stringify(proof)}::jsonb) AS result
    `;
    return row.result;
  }

  async finishLiveImageImport(org: string, pid: string, task: string, target: string,
    importId: string, token: string, path: string, digest: string, size: number) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_finish_live_image_import_v1(${org}::text,${pid}::text,${task}::text,
        ${target}::text,${importId}::text,${token}::text,${path}::text,${digest}::text,${size}::integer) AS result
    `;
    return row.result;
  }

  // One explicit release command turns a frozen three-part editorial DRAFT
  // into ONE ordinary, native MAX publishing Post with an immutable association.
  // The SQL function is the authoritative idempotency/revision/target fence;
  // no direct state update of the managed editorial DRAFT is permitted.
  async releaseEditorialStory(
    orgId: string, postId: string, task: string, target: string,
    actor: string, command: {
      command_id: string;
      action: 'publish_now' | 'queue';
      publish_at: string | null;
    },
  ) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_release_editorial_story_v1(
        ${orgId}::text, ${postId}::text, ${task}::text,
        ${target}::text, ${actor}::text, ${JSON.stringify(command)}::jsonb
      ) AS result
    `;
    return row.result;
  }

  // Trusted, default-off live queue command. The service must verify the
  // signed peer and decode the exact private JPEG before entering this port.
  // The installed SQL independently checks state/pin/bytes and slot under lock.
  async releaseLiveEditorialStory(org: string, pid: string, task: string, target: string,
    actor: string, command: {command_id:string;action:'queue';publish_at:string},
    state: unknown, pin: unknown, bytes: Buffer) {
    if ((org !== 'org-modes' && org !== editorialRealImageScope()?.org_id) || target !== 'max:-73052031470103' ||
        command.action !== 'queue' || process.env.EDITORIAL_TEST_LIVE_IMAGE_RELEASE_ENABLED !== 'true' ||
        process.env.EDITORIAL_TEST_LIVE_IMAGE_RELEASE_WORKER_ENABLED !== '1' ||
        !Buffer.isBuffer(bytes) || bytes.length < 4 || bytes.length > 8388608)
      throw new Error('editorial_live_release_disabled');
    return this._transaction.model.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('postmill.editorial_live_release_enabled','on',true)`;
      // Exact test profile/target, not caller-provided settings or a mutable
      // alias. The SQL release acquires the native task/channel locks itself.
      const [scope] = await tx.$queryRaw<Array<{valid:boolean}>>`
        SELECT EXISTS (
          SELECT 1 FROM "Post" p JOIN "EditorialDraftReceipt" d ON d."postId"=p.id
          WHERE p.id=${pid} AND p."organizationId"=${org} AND p."editorialTaskId"=${task}
            AND ((${org}::text='org-modes' AND d.request->'scope'->>'profile_ref'='review-ci@v77'
              AND d.request->'scope'->>'integration_id'='mock-review-image-automatic'
              AND d.request->'scope'->>'campaign_id'='mock-image-crossdb'
              AND d.request->'scope'->'is_test'='true'::jsonb
              AND d.request->'scope'->>'image_mode'='automatic')
              OR (d.request->'scope'=${JSON.stringify(editorialRealImageScope())}::jsonb
                AND public.postmill_real_test_image_scope_v1(d.request->'scope',${target}::text)))
        ) AS valid
      `;
      if (scope?.valid !== true) throw new Error('editorial_live_release_scope_mismatch');
      const [row] = await tx.$queryRaw<Array<{result:Prisma.JsonValue}>>`
        SELECT public.postmill_release_live_editorial_story_v1(
          ${org}::text,${pid}::text,${task}::text,${target}::text,${actor}::text,
          ${JSON.stringify(command)}::jsonb,${JSON.stringify(state)}::jsonb,
          ${JSON.stringify(pin)}::jsonb,${bytes}::bytea
        ) AS result
      `;
      return row.result;
    }, {isolationLevel:Prisma.TransactionIsolationLevel.ReadCommitted,timeout:5000});
  }

  async readEditorialRelease(orgId: string, sourcePostId: string) {
    const row = await this._post.model.post.findFirst({
      where: { id: sourcePostId, organizationId: orgId, editorialTaskId: { not: null } },
      select: {
        editorialReleaseSource: {
          select: {
            publicationPostId: true,
            commandId: true,
            mode: true,
            publishAt: true,
            createdAt: true,
          },
        },
      },
    });
    return row?.editorialReleaseSource ?? null;
  }

  // Only read an existing unconfirmed event, after revalidating native
  // scope, target and frozen DRAFT. Never poll all orgs or claim work here.
  async readPendingEditorialDelivery(scope: EditorialScope, task: string, target: string) {
    const [result] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_read_editorial_delivery_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text, ${target}::text
      ) AS result
    `;
    return result.result;
  }

  // Only one test organization's frozen MAX story decisions are eligible.
  // This is candidate discovery, NOT permission to submit: every event is
  // revalidated by readPendingEditorialDelivery and the SQL reservation.
  async listPendingEditorialTestDelivery(orgId: string, target: string, allowLiveReview = false) {
    return this._post.$queryRaw<Array<{ task: string; scope: EditorialScope }>>`
      SELECT p."editorialTaskId" AS task, r.request->'scope' AS scope
      FROM "EditorialDecisionOutbox" o
      JOIN "Post" p ON p.id=o."postId"
      JOIN "EditorialDraftReceipt" r ON r."postId"=p.id
      JOIN "Integration" i ON i.id=p."integrationId"
      LEFT JOIN "EditorialDecisionResult" d ON d."eventId"=o."eventId"
      WHERE d."eventId" IS NULL
        AND (${allowLiveReview}::boolean OR NOT EXISTS(
          SELECT 1 FROM "EditorialImageImport" a JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
          WHERE a."postId"=p.id AND a.proof->'manifest'->0->>'mime'='image/jpeg'))
        AND p."organizationId"=${orgId}::text
        AND p.state='DRAFT'
        AND p."editorialTaskId" IS NOT NULL
        AND p."deletedAt" IS NULL
        AND r.request->'scope'->>'org_id'=${orgId}::text
        AND r.request->'scope'->'is_test'='true'::jsonb
        AND r."targetSnapshot"->>'internalId'=${target}::text
        AND i."internalId"=${target}::text
        AND i."providerIdentifier"='max'
        AND NOT i.disabled AND NOT i."refreshNeeded"
        AND i."deletedAt" IS NULL
      ORDER BY o."createdAt" ASC
      LIMIT 10
    `;
  }

  // Durable submit-once fence. Its result is committed BEFORE the signed
  // network request; a second caller receives newly_reserved=false and may
  // first perform signed lookup. SQL verifies the exact pending
  // event and the original immutable scope/target under an advisory lock.
  async reserveEditorialSubmit(scope: EditorialScope, task: string,
    target: string, eventId: string) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_reserve_editorial_delivery_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text,
        ${target}::text, ${eventId}::text
      ) AS result
    `;
    return row.result;
  }

  // Only after a verified negative lookup. The DB enforces the original
  // reservation, exact digest, target, durable limit and cooldown.
  async reserveEditorialRecovery(scope: EditorialScope, task: string,
    target: string, eventId: string, digest: string) {
    const [row] = await this._post.$queryRaw<Array<{ result: boolean }>>`
      SELECT public.postmill_reserve_editorial_recovery_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text,
        ${target}::text, ${eventId}::text, ${digest}::text
      ) AS result
    `;
    return row.result;
  }

  // Exact test-only accepted return requests that still await a newer artifact.
  // Revalidated by the transactional import function after signed lookup.
  async listPendingEditorialTextRevisions(orgId: string, target: string, allowMock = false, allowLive = false) {
    return this._post.$queryRaw<Array<{ task: string; scope: EditorialScope; eventId: string; digest: string; nativePin?: import('./editorial-signed-transport').EditorialLiveReviewPin | null }>>`
      SELECT p."editorialTaskId" AS task, d.request->'scope' AS scope,
             o."eventId", o."payloadHash" AS digest,
             public.postmill_live_image_pin_v1(p.id,o.payload->'image') AS "nativePin"
      FROM "EditorialDecisionOutbox" o
      JOIN "EditorialDecisionResult" r ON r."eventId"=o."eventId"
      JOIN "Post" p ON p.id=o."postId"
      JOIN "EditorialDraftReceipt" d ON d."postId"=p.id
      JOIN "Integration" i ON i.id=p."integrationId"
      LEFT JOIN "EditorialTextRevision" v ON v."requestEventId"=o."eventId"
      WHERE v."requestEventId" IS NULL AND o.payload->>'action'='request_text_changes'
        AND r.outcome->>'status'='accepted'
        AND p."organizationId"=${orgId}::text AND p.state='DRAFT' AND p."deletedAt" IS NULL
        AND p."editorialTaskId" IS NOT NULL
        AND d.request->'scope'->>'org_id'=${orgId}::text
        AND d.request->'scope'->'is_test'='true'::jsonb
        AND ((${allowLive}::boolean AND (public.postmill_mock_image_review_scope_v1(d.request->'scope',${target}::text)
            OR (d.request->'scope'=${JSON.stringify(editorialRealImageScope())}::jsonb
              AND public.postmill_real_test_image_scope_v1(d.request->'scope',${target}::text)))
            AND public.postmill_live_image_pin_v1(p.id,o.payload->'image') IS NOT NULL)
          OR ((d.request->'scope'->>'image_mode'='disabled'
            OR (d.request->'scope'=${JSON.stringify(editorialRealImageScope())}::jsonb
              AND public.postmill_real_test_image_scope_v1(d.request->'scope',${target}::text))
            OR (${allowMock}::boolean AND
            public.postmill_mock_image_review_scope_v1(d.request->'scope',${target}::text)))
            AND NOT EXISTS(SELECT 1 FROM "EditorialImageImport" a JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
              WHERE a."postId"=p.id AND a.proof->'manifest'->0->>'mime'='image/jpeg')))
        AND d."targetSnapshot"->>'internalId'=${target}::text AND i."internalId"=${target}::text
        AND i."providerIdentifier"='max' AND NOT i.disabled AND NOT i."refreshNeeded"
        AND i."deletedAt" IS NULL
        AND public.postmill_editorial_confirmed_v1(p.id)->>'status'='idle'
        AND public.postmill_editorial_confirmed_v1(p.id)->>'latest_event_id'=o."eventId"
        AND public.postmill_editorial_confirmed_v1(p.id)->'last_confirmed_state'->>'text_status'='changes_requested'
        AND NOT EXISTS(SELECT 1 FROM "EditorialRelease" x WHERE x."sourcePostId"=p.id)
      ORDER BY o."createdAt" ASC LIMIT 10
    `;
  }

  async importEditorialTextRevision(scope: EditorialScope, task: string, target: string,
    eventId: string, digest: string, proof: object) {
    const [row] = await this._post.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
      SELECT public.postmill_import_editorial_revision_v1(
        ${JSON.stringify(scope)}::jsonb, ${task}::text, ${target}::text,
        ${eventId}::text, ${digest}::text, ${JSON.stringify(proof)}::jsonb
      ) AS result
    `;
    return row.result;
  }

  async importEditorialLiveTextRevision(scope: EditorialScope,task: string,target: string,
    eventId: string,digest: string,proof: object,pin: object) {
    const [row] = await this._post.$queryRaw<Array<{result:Prisma.JsonValue}>>`
      SELECT public.postmill_import_editorial_live_revision_v1(
        ${JSON.stringify(scope)}::jsonb,${task}::text,${target}::text,${eventId}::text,${digest}::text,
        ${JSON.stringify(proof)}::jsonb,${JSON.stringify(pin)}::jsonb
      ) AS result
    `;
    return row.result;
  }

  private async _enrichWithUnreadComments(posts: any[], userId: string): Promise<void> {
    const postIds = posts.map(p => p.id);
    const unreadMap = new Map<string, number>();

    if (postIds.length > 0) {
      const unreadRows = await this._socialComment.$queryRaw<
        Array<{ post_id: string; unread: number }>
      >`
        SELECT
          sc."postId" AS post_id,
          COUNT(*)::int AS unread
        FROM "SocialComment" sc
        LEFT JOIN "PostCommentRead" pcr
          ON pcr."postId" = sc."postId" AND pcr."userId" = ${userId}
        WHERE
          sc."postId" IN (${Prisma.join(postIds)})
          AND sc."deletedAt" IS NULL
          AND sc."isOwn" = false
          AND (pcr."lastReadAt" IS NULL OR sc."platformCreatedAt" > pcr."lastReadAt")
        GROUP BY sc."postId"
      `;

      for (const { post_id, unread } of unreadRows) {
        unreadMap.set(post_id, unread);
      }
    }

    for (const post of posts) {
      (post as any).unreadComments = unreadMap.get(post.id) || 0;
    }
  }

  searchForMissingThreeHoursPosts() {
    return this._post.model.post.findMany({
      where: {
        integration: {
          providerIdentifier: { not: 'max' },
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
        },
        publishDate: {
          gte: dayjs.utc().subtract(2, 'day').toDate(),
          // 2.1: restore the 3-hour grace this "three hours" finder implied — only
          // recover posts overdue by >3h, so a run legitimately mid-publish (provider
          // 5xx backoff, slow media upload) at the top of the hour isn't cancelled.
          lt: dayjs.utc().subtract(3, 'hour').toDate(),
        },
        state: 'QUEUE',
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        organizationId: true,
        integration: {
          select: {
            providerIdentifier: true,
            // 4.13: include the pinned version so the recovery-enqueue path can
            // resolve the exact adapter (and reject a retired one).
            providerVersion: true,
          },
        },
        publishDate: true,
        settings: true,
      },
    });
  }

  getOldPosts(
    orgId: string,
    date: string,
    options?: { take?: number; page?: number }
  ) {
    const take = options?.take && options.take > 0 ? options.take : 100;
    const page = options?.page && options.page > 0 ? options.page : 1;
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
        },
        organizationId: orgId,
        publishDate: {
          lte: dayjs(date).toDate(),
        },
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: {
        publishDate: 'desc',
      },
      take,
      skip: (page - 1) * take,
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  updateImages(id: string, images: string, orgId: string) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
      },
      data: {
        image: images,
      },
    });
  }

  getPostUrls(orgId: string, ids: string[]) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        id: {
          in: ids,
        },
      },
      select: {
        id: true,
        releaseURL: true,
      },
    });
  }

  async getPosts(orgId: string, query: GetPostsDto, userId?: string) {
    // Use the provided start and end dates directly
    const startDate = dayjs.utc(query.startDate).toDate();
    // 4.3b: clamp the window server-side to ~92 days. A caller-supplied multi-year
    // range multiplied by a small `intervalInDays` in the expansion loop below would
    // otherwise generate an unbounded number of synthetic posts (DoS).
    const MAX_WINDOW_DAYS = 92;
    const requestedEnd = dayjs.utc(query.endDate);
    const maxEnd = dayjs.utc(startDate).add(MAX_WINDOW_DAYS, 'day');
    const endDate = (requestedEnd.isAfter(maxEnd) ? maxEnd : requestedEnd).toDate();

    const list = await this._post.model.post.findMany({
      where: {
        AND: [
          {
            OR: [
              {
                organizationId: orgId,
              },
            ],
          },
          {
            OR: [
              {
                publishDate: {
                  gte: startDate,
                  lte: endDate,
                },
              },
              {
                intervalInDays: {
                  not: null,
                },
              },
            ],
          },
        ],
        integration: {
          deletedAt: null,
          organizationId: orgId,
        },
        deletedAt: null,
        parentPostId: null,
      },
      // 4.3b: bound the base row set feeding the interval expansion.
      take: 1000,
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        releaseId: true,
        state: true,
        error: true,
        intervalInDays: true,
        group: true,
        creationMethod: true,
        campaignId: true,
        approvalStatus: true,
        image: true,
        settings: true,
        lastViews: true,
        lastLikes: true,
        lastComments: true,
        commentCount: true,
        tags: {
          select: {
            tag: true,
          },
        },
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
            // Channel handle — the calendar's mini-post cards render it as @handle.
            profile: true,
          },
        },
      },
    });

    const posts = list.reduce((all, post) => {
      if (!post.intervalInDays) {
        return [...all, post];
      }

      const addMorePosts = [];
      let startingDate = dayjs.utc(post.publishDate);
      while (dayjs.utc(endDate).isSameOrAfter(startingDate)) {
        if (dayjs(startingDate).isSameOrAfter(dayjs.utc(post.publishDate))) {
          addMorePosts.push({
            ...post,
            publishDate: startingDate.toDate(),
            actualDate: post.publishDate,
          });
        }

        startingDate = startingDate.add(post.intervalInDays, 'days');
      }

      return [...all, ...addMorePosts];
    }, [] as any[]);

    if (userId) {
      await this._enrichWithUnreadComments(posts, userId);
    }

    // Derive a compact media type from the (heavy) image JSON and the per-post
    // heading colour from `settings`, then strip the raw `image`/`settings` so the
    // calendar payload stays lean.
    return posts.map((post) => {
      const { image, settings, ...rest } = post;
      let color: string | null = null;
      if (settings) {
        try {
          color = JSON.parse(settings)?.color ?? null;
        } catch {
          color = null;
        }
      }
      return {
        ...rest,
        mediaType: this._computeMediaType(image),
        color,
        thumb: this._computeThumb(image),
      };
    });
  }

  // Lean media preview for the calendar cards: first media item's path plus the
  // total media count. Never returns the full `image` JSON.
  private _computeThumb(
    imageJson?: string | null
  ): { path: string; count: number } | null {
    if (!imageJson) return null;
    try {
      const arr = JSON.parse(imageJson);
      if (!Array.isArray(arr) || arr.length === 0) return null;
      const first = arr.find(
        (m: any) => typeof m?.path === 'string' && m.path.length > 0
      );
      if (!first) return null;
      return { path: first.path, count: arr.length };
    } catch {
      return null;
    }
  }

  private _computeMediaType(imageJson?: string | null): 'none' | 'image' | 'video' {
    if (!imageJson) return 'none';
    try {
      const arr = JSON.parse(imageJson);
      if (!Array.isArray(arr) || arr.length === 0) return 'none';
      const isVideo = (m: any) =>
        typeof m?.path === 'string' && isVideoPath(m.path);
      return arr.some(isVideo) ? 'video' : 'image';
    } catch {
      return 'none';
    }
  }

  // Sets the heading colour on every post in a group (stored in `settings` JSON).
  // A null/empty colour clears it (reverts to the default primary blue).
  async setGroupColor(orgId: string, group: string, color: string | null) {
    const posts = await this._post.model.post.findMany({
      where: { organizationId: orgId, group, deletedAt: null },
      select: { id: true, settings: true },
    });
    // 4.3f: batch the per-post updates into a single transaction instead of N awaited
    // round-trips.
    const updates = posts.map((post) => {
      let settings: any = {};
      try {
        settings = post.settings ? JSON.parse(post.settings) : {};
      } catch {
        settings = {};
      }
      if (color) settings.color = color;
      else delete settings.color;
      return this._post.model.post.update({
        where: { id: post.id, organizationId: orgId },
        data: { settings: JSON.stringify(settings) },
      });
    });
    if (updates.length) {
      await this._transaction.model.$transaction(updates);
    }
    return { color: color || null };
  }

  async getPostsList(orgId: string, query: GetPostsListDto, userId?: string) {
    const page = query.page || 0;
    const limit = query.limit || 20;
    const skip = page * limit;

    const stateFilter = query.state || 'all';
    const stateAndDate =
      stateFilter === 'scheduled'
        ? {
            state: State.QUEUE,
          }
        : stateFilter === 'draft'
        ? { state: State.DRAFT }
        : stateFilter === 'published'
        ? { state: State.PUBLISHED }
        : {
            state: {
              in: [State.QUEUE, State.DRAFT, State.PUBLISHED, State.ERROR],
            },
          };

    const orderDirection: 'asc' | 'desc' =
      stateFilter === 'published' ? 'desc' : 'asc';

    const where = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      ...stateAndDate,
      // Published posts were already posted (publishDate in the past), so fetch
      // all of them; everything else stays upcoming. Ordering handles the rest.
      ...(stateFilter === 'published'
        ? {}
        : { publishDate: { gte: dayjs.utc().toDate() } }),
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
      intervalInDays: null as number | null,

      integration: {
        deletedAt: null as any,
        organizationId: orgId,
      },
    };

    const [posts, total] = await Promise.all([
      this._post.model.post.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          publishDate: orderDirection,
        },
        select: {
          id: true,
          content: true,
          publishDate: true,
          releaseURL: true,
          releaseId: true,
          state: true,
          intervalInDays: true,
          group: true,
          creationMethod: true,
          lastViews: true,
          lastLikes: true,
          lastComments: true,
          commentCount: true,
          tags: {
            select: {
              tag: true,
            },
          },
          integration: {
            select: {
              id: true,
              providerIdentifier: true,
              name: true,
              picture: true,
              // Channel handle — the list view renders the same mini-post cards.
              profile: true,
            },
          },
        },
      }),
      this._post.model.post.count({ where }),
    ]);

    if (userId) {
      await this._enrichWithUnreadComments(posts, userId);
    }

    return {
      posts,
      total,
      page,
      limit,
      hasMore: skip + posts.length < total,
    };
  }

  async deletePost(orgId: string, group: string) {
    // Collect ALL parent (channel-root) post ids BEFORE the soft-delete: every
    // parent has its own pending Inngest publish run (one post/publish per
    // channel), and post/cancel matches a single postId — the caller needs the
    // full list to cancel the whole group.
    const posts = await this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        group,
        parentPostId: null,
      },
      select: {
        id: true,
      },
    });

    const { count } = await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    return { count, post: posts[0] ?? null, posts };
  }

  // Publish-time delete guard: cheap deletedAt re-read by primary key. A group
  // delete landing after the atomic publish claim (state PUBLISHING) is
  // otherwise never re-checked before postSocial/postComment publish.
  async isDeleted(id: string): Promise<boolean> {
    const post = await this._post.model.post.findUnique({
      where: { id },
      select: { deletedAt: true },
    });
    return !post || !!post.deletedAt;
  }

  // No pagination/cap here on purpose: the `where: { group }` already bounds this to a single
  // group's posts, which feeds arrangePostsByGroup() to reconstruct the parent/child thread tree.
  // A page cap would silently truncate that tree. The unbounded per-org scan that D3 bounds is
  // getOldPosts (above), not this group-scoped read.
  getPostsByGroup(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        group,
        organizationId: orgId,
        deletedAt: null,
      },
      include: {
        integration: true,
        tags: {
          select: {
            tag: true,
          },
        },
      },
    }).then((posts) => posts.map(decryptPostIntegrationTokens));
  }

  async getPost(
    id: string,
    organizationId: string,
    includeIntegration = false,
    isFirst?: boolean
  ) {
    const post = await this._post.model.post.findUnique({
      where: {
        id,
        organizationId,
        deletedAt: null,
      },
      include: {
        ...(includeIntegration
          ? {
              integration: true,
              tags: {
                select: {
                  tag: true,
                },
              },
            }
          : {}),
        childrenPost: true,
      },
    });
    return decryptPostIntegrationTokens(post);
  }

  updatePost(id: string, postId: string, releaseURL: string, orgId: string) {
    return this._post.model.post.update({
      where: {
        id,
        // 4.4a: org scoping is REQUIRED on the publish-path mutators — always
        // scope the write so a mis-threaded id can't touch another org's row.
        organizationId: orgId,
      },
      data: {
        state: 'PUBLISHED',
        releaseURL,
        releaseId: postId,
      },
    });
  }

  updatePostSettings(id: string, settings: string, orgId: string) {
    return this._post.model.post.update({
      where: {
        id,
        // 4.4a: org scoping is REQUIRED on the publish-path mutators.
        organizationId: orgId,
      },
      data: { settings },
    });
  }

  updateReleaseId(id: string, orgId: string, releaseId: string) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
        releaseId: 'missing',
      },
      data: {
        releaseId: String(releaseId),
      },
    });
  }

  // Classify from the native release/source/import ledger, not job settings.
  // An incomplete editorial image release must never fall back to ordinary.
  async classifyEditorialLiveRelease(org: string, publication: string) {
    const [row] = await this._post.$queryRaw<Array<{ route: string }>>`
      SELECT CASE
        WHEN r."publicationPostId" IS NULL THEN 'ordinary'
        WHEN src.id IS NULL OR d."postId" IS NULL THEN 'blocked'
        WHEN EXISTS (
          SELECT 1 FROM "EditorialImageImport" a
          LEFT JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
          WHERE a."postId"=src.id AND
            (a.proof->'manifest'->0->>'mime'='image/jpeg'
             OR b."storagePath" LIKE 'editorial-private:v1:%')
        ) THEN 'live'
        WHEN d.request->'scope'->>'image_mode'='disabled'
          AND NOT EXISTS (SELECT 1 FROM "EditorialImageImport" a WHERE a."postId"=src.id)
          THEN 'ordinary'
        WHEN EXISTS (
          SELECT 1 FROM "EditorialImageImport" a
          JOIN "EditorialImageImportReceipt" b ON b."importId"=a.id
          JOIN "File" f ON f.id=b."fileId"
          WHERE a."postId"=src.id AND a.proof->'manifest'->0->>'mime'='image/png'
            AND f."organizationId"=${org} AND f."deletedAt" IS NULL
            AND f.metadata->>'internal'='editorial-mock'
            AND f.path=b."storagePath" AND f.path NOT LIKE 'editorial-private:v1:%'
            AND dst.settings::jsonb->>'storyImageId'=b."fileId"
            AND dst.settings::jsonb->>'storyImageSha256'=b."assetSha256"
        ) THEN 'ordinary'
        ELSE 'blocked'
      END AS route
      FROM "Post" dst
      LEFT JOIN "EditorialRelease" r ON r."publicationPostId"=dst.id
      LEFT JOIN "Post" src ON src.id=r."sourcePostId" AND src."organizationId"=dst."organizationId"
      LEFT JOIN "EditorialDraftReceipt" d ON d."postId"=src.id
      WHERE dst.id=${publication} AND dst."organizationId"=${org}
    `;
    return row?.route === 'ordinary' || row?.route === 'live' ? row.route : 'blocked';
  }

  // Installed 61 projection. No HTTP or private-file IO in the transaction.
  async readEditorialLiveReleasePhoto(org: string, publication: string, occurrence: string,
    expected: { content: string; settings: string; integrationId: string; partsSha256: string },
    operation?: string) {
    if ((org !== 'org-modes' && org !== editorialRealImageScope()?.org_id) || !/^[0-9a-f]{32}$/.test(publication) ||
        !/^max_[0-9a-f]{64}$/.test(occurrence) ||
        !/^[0-9a-f]{64}$/.test(expected.partsSha256) ||
        process.env.EDITORIAL_TEST_LIVE_IMAGE_RELEASE_WORKER_ENABLED !== '1') return null;
    return this._transaction.model.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('postmill.editorial_live_release_worker_enabled','on',true)`;
      const [row] = await tx.$queryRaw<Array<{ result: Prisma.JsonValue }>>`
        SELECT public.postmill_read_live_release_photo_v1(
          ${org}::text,${publication}::text,${occurrence}::text,
          ${operation !== undefined}::boolean,${operation ?? null}::text
        ) AS result
      `;
      if (!row?.result) return null;
      const [match] = await tx.$queryRaw<Array<{ valid: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM "Post" p
          JOIN "EditorialRelease" r ON r."publicationPostId"=p.id
          JOIN "EditorialDraftReceipt" d ON d."postId"=r."sourcePostId"
          WHERE p.id=${publication} AND p."organizationId"=${org}
            AND p.content=${expected.content} AND p.settings=${expected.settings}
            AND p.image='[]' AND p."integrationId"=${expected.integrationId}
            AND ((${org}::text='org-modes' AND d.request->'scope'->>'profile_ref'='review-ci@v77'
              AND d.request->'scope'->>'integration_id'='mock-review-image-automatic'
              AND d.request->'scope'->>'campaign_id'='mock-image-crossdb'
              AND d.request->'scope'->'is_test'='true'::jsonb)
              OR (d.request->'scope'=${JSON.stringify(editorialRealImageScope())}::jsonb
                AND public.postmill_real_test_image_scope_v1(d.request->'scope','max:-73052031470103')))
            AND (${operation === undefined}::boolean OR EXISTS (
              SELECT 1 FROM "MaxDeliveryAttempt" a
              WHERE a."occurrenceId"=${occurrence} AND a.number=1 AND a.state='STARTED'
                AND a.target->>'storygoOperationId'=${operation ?? null}
                AND a.target->>'storyPartsSha256'=${expected.partsSha256}
            ))
        ) AS valid
      `;
      return match?.valid === true ? row.result : null;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 5000 });
  }

  private maxOccurrences() { return new MaxOccurrences(this._transaction.model); }
  pauseMaxOccurrences(id: string, org: string) { return this.maxOccurrences().pause(id, org); }
  maxWebhookSnapshot(id: string, org: string, occurrence: string) { return this.maxOccurrences().webhookSnapshot(id, org, occurrence); }
  listMaxOccurrences(id: string, org: string, cursor?: string) { return this.maxOccurrences().list(id, org, cursor); }
  initialMaxOccurrence(id: string, org: string) { return this.maxOccurrences().initial(id, org); }
  planMaxOccurrence(id: string, org: string, occurrence: string) { return this.maxOccurrences().plan(id, org, occurrence); }
  pendingMaxOccurrences() { return this.maxOccurrences().pending(); }
  unresolvedStoryGoOccurrences() { return this.maxOccurrences().unresolvedStoryGo(); }
  failMaxOccurrence(id: string, org: string, occurrence: string) { return this.maxOccurrences().fail(id, org, occurrence); }
  beginMaxDelivery(id: string, org: string, target: Record<string,string> = {}, occurrence?: string, expectedAttempt?: number) {
    return this.maxOccurrences().begin(id, org, occurrence, target, expectedAttempt);
  }
  confirmMaxDelivery(id: string, org: string, attempt: number, receipt: any, occurrence: string) {
    return this.maxOccurrences().confirm(id, org, occurrence, attempt, receipt);
  }
  authorizeMaxRetry(id: string, org: string, attempt: number, actor: string, occurrence: string) {
    return this.maxOccurrences().authorize(id, org, occurrence, attempt, actor);
  }

  // 0.7: atomic publish state-claim. Flips exactly one QUEUE post to PUBLISHING and
  // returns the affected row count — the worker aborts the run when count === 0 so a
  // recovery enqueue racing a live run (or a "post now" during sleep) can't double-post.
  // D2: org-scoped so a leaked id cannot claim another tenant's post.
  async claimForPublish(id: string, orgId: string): Promise<number> {
    const { count } = await this._post.model.post.updateMany({
      where: { id, organizationId: orgId, state: 'QUEUE', deletedAt: null },
      data: { state: 'PUBLISHING' },
    });
    return count;
  }

  // Recover ordinary providers and provably unstarted MAX work normally.
  // A MAX STARTED marker survives crashes and cannot be automatically requeued.
  // Quarantine it after the grace period, without the old finder's two-day floor.
  async resetStalePublishingToQueue(): Promise<number> {
    const { count } = await this._post.model.post.updateMany({
      where: {
        integration: { providerIdentifier: { not: 'max' } },
        state: 'PUBLISHING',
        deletedAt: null,
        publishDate: {
          gte: dayjs.utc().subtract(2, 'day').toDate(),
          lt: dayjs.utc().subtract(3, 'hour').toDate(),
        },
      },
      data: { state: 'QUEUE' },
    });
    return count;
  }

  private _redactSensitive(value: string): string {
    const SENSITIVE_KEYS = [
      'token', 'accessToken', 'access_token', 'refreshToken', 'refresh_token',
      'apiKey', 'api_key', 'secret', 'password', 'Authorization',
      // 4.1a: compound keys added explicitly — the `\b${key}\b` boundary on `secret`
      // won't match inside `client_secret`, so the underscore-joined names need their own
      // entries. `cookie`/`set-cookie` and private-key variants likewise.
      'client_secret', 'clientSecret', 'cookie', 'set-cookie',
      'privateKey', 'private_key',
    ];
    let result = value;
    for (const key of SENSITIVE_KEYS) {
      const regex = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`, 'gi');
      result = result.replace(regex, `$1"[REDACTED]"`);
      const regex2 = new RegExp(`(\\b${key}\\b\\s*[:=]\\s*)[^\\s,;&"]+`, 'gi');
      result = result.replace(regex2, `$1[REDACTED]`);
    }
    return result;
  }

  async changeState(id: string, state: State, orgId: string, err?: any, body?: any) {
    const update = await this._post.model.post.update({
      where: {
        id,
        // 4.4a: org scoping is REQUIRED on the publish-path mutators — always
        // scope the write so a mis-threaded id can't touch another org's row.
        organizationId: orgId,
        ...(state === 'PUBLISHED' ? {} : { OR: [{ integration: { providerIdentifier: { not: 'max' } } }, { maxDelivery: { equals: Prisma.DbNull } },
          { maxDelivery: { path: ['state'], not: 'CONFIRMED' } }] }),
      },
      data: {
        state,
        ...(err
          ? { error: typeof err === 'string' ? this._redactSensitive(err) : this._redactSensitive(JSON.stringify(err)) }
          : {}),
      },
      include: {
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
      },
    }).catch(async err => {
      if (err?.code === 'P2025') {
        const confirmed = await this._post.model.post.findFirst({ where: { id, organizationId: orgId,
          maxDelivery: { path: ['state'], equals: 'CONFIRMED' } }, include: { integration: { select: { providerIdentifier: true } } } });
        if (confirmed) return confirmed;
      }
      throw err;
    });

    if (state === 'ERROR' && err && body) {
      try {
        const safeErr = typeof err === 'string' ? err : this._redactSensitive(JSON.stringify(err));
        const safeBody = typeof body === 'string' ? body : this._redactSensitive(JSON.stringify(body));
        await this._errors.model.errors.create({
          data: {
            message: safeErr,
            organizationId: update.organizationId,
            platform: update.integration.providerIdentifier,
            postId: update.id,
            body: safeBody,
          },
        });
      } catch (err) {}
    }

    return update;
  }

  getErrorsByPostIds(postIds: string[]) {
    return this._errors.model.errors.findMany({
      where: {
        postId: { in: postIds },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async changeMaxDate(org: string, id: string, date: string, isDraft: boolean, action: 'schedule' | 'update') {
    const post = await this._transaction.model.$transaction(tx => tx.post.findFirstOrThrow({ where: { id, organizationId: org, integration: { providerIdentifier: 'max' } }, include: { integration: true } }));
    return this.changeDate(org, id, date, isDraft, action, maxTarget(post.integration));
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    isDraft: boolean,
    action: 'schedule' | 'update' = 'schedule',
    binding?: ReturnType<typeof maxTarget>
  ) {
    return this._post.model.post.update({
      where: {
        organizationId: orgId,
        id,
      },
      data: {
        publishDate: dayjs(date).toDate(),
        ...(binding && action === 'schedule' ? { maxTarget: binding, maxScheduleRevision: { increment: 1 } } : {}),
        // schedule: set state to QUEUE (or DRAFT if it was a draft)
        // update: don't change the state
        ...(action === 'schedule'
          ? {
              state: isDraft ? 'DRAFT' : 'QUEUE',
              releaseId: null,
              releaseURL: null,
            }
          : {}),
      },
    });
  }

  countPostsFromDay(orgId: string, date: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: date,
        },
        OR: [
          {
            deletedAt: null,
            state: {
              in: ['QUEUE'],
            },
          },
          {
            // 4.3e: exclude soft-deleted rows from the PUBLISHED branch too, so a
            // deleted post isn't counted against the quota (the QUEUE branch already
            // filtered it). Quota semantic: deleting a *scheduled* post frees its slot.
            deletedAt: null,
            state: 'PUBLISHED',
          },
        ],
      },
    });
  }

  async createOrUpdatePost(
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string,
    body: PostBody,
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter?: number,
    campaignId?: string,
    brandId?: string,
    createdById?: string,
  ) {
    const posts: Prisma.PostGetPayload<{
      select: {
        id: true;
        state: true;
        integration: {
          select: {
            id: true;
            providerIdentifier: true;
            providerVersion: true;
          };
        };
      };
    }>[] = [];
    const maxIntegration = (body.settings as any)?.__type === 'max'
      ? await this._transaction.model.$transaction(tx => tx.integration.findFirstOrThrow({ where: { id: body.integration.id, organizationId: orgId, providerIdentifier: 'max', deletedAt: null } }))
      : undefined;
    const uuid = uuidv4();

    for (const value of body.value) {
      const updateData = (type: 'create' | 'update') => ({
        ...(maxIntegration && (type === 'create' || state !== 'update') ? { maxTarget: maxTarget(maxIntegration) } : {}),
        publishDate: dayjs(date).toDate(),
        integration: {
          connect: {
            id: body.integration.id,
            organizationId: orgId,
          },
        },
        ...(posts?.[posts.length - 1]?.id
          ? {
              parentPost: {
                connect: {
                  id: posts[posts.length - 1]?.id,
                },
              },
            }
          : type === 'update'
          ? {
              parentPost: {
                disconnect: true,
              },
            }
          : {}),
        content: value.content,
        delay: value.delay || 0,
        group: uuid,
        intervalInDays: inter ? +inter : null,

        ...(type === 'create' ? { creationMethod } : {}),
        ...(type === 'create' && createdById ? { createdById } : {}),
        ...(state === 'update'
          ? {}
          : {
              state:
                state === 'draft' ? ('DRAFT' as const) : ('QUEUE' as const),
            }),
        image: JSON.stringify(value.image),
        settings: JSON.stringify(body.settings),
        ...(state === 'draft' && campaignId ? { approvalStatus: 'pending' as const } : {}),
        organization: {
          connect: {
            id: orgId,
          },
        },
      });

      posts.push(
        await this._post.model.post.upsert({
          where: {
            // 0.1: org-scope the upsert key (extendedWhereUnique). A client-supplied
            // `value.id` belonging to another org fails this where and falls through to
            // `create` (which never sets `id`, so a fresh server cuid is minted) — closing
            // the cross-tenant hijack and id-squatting.
            id: value.id || uuidv4(),
            organizationId: orgId,
          },
          create: { ...updateData('create'), ...(campaignId ? { campaign: { connect: { id: campaignId } } } : {}), ...(brandId ? { brand: { connect: { id: brandId } } } : {}) },
          update: {
            ...updateData('update'),
            ...(maxIntegration && ['schedule', 'now'].includes(state) ? { maxScheduleRevision: { increment: 1 } } : {}),

          },
          select: {
            id: true,
            state: true,
            integration: {
              select: {
                id: true,
                providerIdentifier: true,
                providerVersion: true,
              },
            },
          },
        })
      );

      if (posts.length === 1) {
        await this._tagsPosts.model.tagsPosts.deleteMany({
          where: {
            post: {
              id: posts[0].id,
              organizationId: orgId,
            },
          },
        });

        if (tags.length) {
          const tagsList = await this._tags.model.tags.findMany({
            where: {
              orgId: orgId,
              deletedAt: null,
              name: {
                in: tags.map((tag) => tag.label).filter((f) => f),
              },
            },
          });

          if (tagsList.length) {
            await this._post.model.post.update({
              where: {
                id: posts[posts.length - 1].id,
                organizationId: orgId,
              },
              data: {
                tags: {
                  createMany: {
                    data: tagsList.map((tag) => ({
                      tagId: tag.id,
                    })),
                  },
                },
              },
            });
          }
        }
      }
    }

    const previousPost = body.group
      ? (
          await this._post.model.post.findFirst({
            where: {
              group: body.group,
              // 0.2: org-scope the group cleanup so a guessed foreign group uuid
              // can't leak a foreign post id or soft-delete another org's thread.
              organizationId: orgId,
              deletedAt: null,
              parentPostId: null,
            },
            select: {
              id: true,
            },
          })
        )?.id!
      : undefined;

    if (body.group) {
      await this._post.model.post.updateMany({
        where: {
          group: body.group,
          // 0.2: org-scope the group cleanup (see above).
          organizationId: orgId,
          deletedAt: null,
        },
        data: {
          parentPostId: null,
          deletedAt: new Date(),
        },
      });
    }

    return { previousPost, posts };
  }

  async getPostById(id: string, org: string) {
    const post = await this._post.model.post.findUnique({
      where: {
        id,
        organizationId: org,
      },
      include: {
        integration: true,
      },
    });
    return decryptPostIntegrationTokens(post);
  }

  findAllExistingCategories() {
    return this._popularPosts.model.popularPosts.findMany({
      select: {
        category: true,
      },
      distinct: ['category'],
    });
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
      },
      select: {
        topic: true,
      },
      distinct: ['topic'],
    });
  }

  findPopularPosts(category: string, topic?: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
        ...(topic ? { topic } : {}),
      },
      select: {
        content: true,
        hook: true,
      },
    });
  }

  createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._popularPosts.model.popularPosts.create({
      data: {
        category: post.category,
        topic: post.topic,
        content: post.content,
        hook: post.hook,
      },
    });
  }

  async getPostsCountsByDates(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs,
    integrationId?: string
  ) {
    const dates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        organizationId: orgId,
        // A MAX story occupies exactly one slot on its own channel. Never
        // block other channels just because they use the same wall-clock slot.
        // Preserve legacy organization-wide behavior when no channel is given.
        ...(integrationId ? {
          integrationId,
          state: { in: [State.QUEUE, State.PUBLISHING] },
        } : {}),
        publishDate: {
          in: times.map((time) => {
            return date.clone().add(time, 'minutes').toDate();
          }),
        },
      },
      // 4.3e: only `publishDate` is read below — avoid fetching full (heavy) rows.
      select: { publishDate: true },
    });

    return times.filter(
      (time) =>
        date.clone().add(time, 'minutes').isAfter(dayjs.utc()) &&
        !dates.find((dateFind) => {
          return (
            dayjs
              .utc(dateFind.publishDate)
              .diff(date.clone().startOf('day'), 'minutes') == time
          );
        })
    );
  }

  async getComments(postId: string) {
    return this._comments.model.comments.findMany({
      where: {
        postId,
        deletedAt: null,
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  async getTags(orgId: string) {
    return this._tags.model.tags.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.create({
      data: {
        orgId,
        name: body.name,
        color: body.color,
      },
    });
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.update({
      where: {
        // 0.3: org-scope the tag write (mirror deleteTag) — the orgId param was dead,
        // letting any user rename/recolor any org's tag by id. P2025 surfaces as 404.
        id,
        orgId,
      },
      data: {
        name: body.name,
        color: body.color,
      },
    });
  }

  deleteTag(id: string, orgId: string) {
    return this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        deletedAt: new Date(),
      },
    });
  }

  createComment(
    orgId: string,
    userId: string,
    postId: string,
    content: string
  ) {
    return this._comments.model.comments.create({
      data: {
        organizationId: orgId,
        userId,
        postId,
        content,
      },
    });
  }

  async updateCommentCount(postId: string, count: number, orgId: string) {
    return this._post.model.post.update({
      where: { id: postId, organizationId: orgId },
      data: { commentCount: count },
    });
  }

  getPostByForWebhookId(postId: string, orgId: string) {
    return this._post.model.post.findMany({
      where: {
        id: postId,
        organizationId: orgId,
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  async getPostsSince(orgId: string, since: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: new Date(since),
        },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  getTotalPostCount(orgId: string) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getScheduledPostCount(orgId: string) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.QUEUE,
        publishDate: { gte: dayjs.utc().toDate() },
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getPublishedPostCountSince(orgId: string, since: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.PUBLISHED,
        publishDate: { gte: since },
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getDraftPostCount(orgId: string) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.DRAFT,
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getFailedPosts(orgId: string, since: Date, limit: number) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.ERROR,
        deletedAt: null,
        parentPostId: null,
        updatedAt: { gte: since },
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { updatedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        content: true,
        error: true,
        publishDate: true,
        updatedAt: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  getFailedPostCount(orgId: string, since: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.ERROR,
        deletedAt: null,
        parentPostId: null,
        updatedAt: { gte: since },
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getTopPosts(orgId: string, since: Date, limit: number) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.PUBLISHED,
        deletedAt: null,
        parentPostId: null,
        publishDate: { gte: since },
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { publishDate: 'desc' },
      take: 50,
      select: {
        id: true,
        content: true,
        publishDate: true,
        lastViews: true,
        lastLikes: true,
        lastComments: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  getPendingApprovalPosts(orgId: string, limit: number) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.DRAFT,
        approvalStatus: 'pending',
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        content: true,
        publishDate: true,
        createdAt: true,
        campaign: {
          select: {
            id: true,
            name: true,
          },
        },
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  getPendingApprovalPostCount(orgId: string) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: State.DRAFT,
        approvalStatus: 'pending',
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
    });
  }

  getScheduledPostDates(orgId: string, from: Date, to: Date) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.QUEUE,
        deletedAt: null,
        parentPostId: null,
        publishDate: { gte: from, lte: to },
        integration: { deletedAt: null, organizationId: orgId },
      },
      select: {
        publishDate: true,
      },
      orderBy: { publishDate: 'asc' },
    });
  }

  async retryPost(id: string, orgId: string, publishDate: Date) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
        state: 'ERROR',
        OR: [{ integration: { providerIdentifier: { not: 'max' } } },
          { maxDelivery: { equals: Prisma.DbNull } }, { maxDelivery: { path: ['state'], equals: 'READY' } }],
      },
      data: {
        state: State.QUEUE,
        error: null,
        publishDate,
      },
      include: {
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }

  getCampaignDrafts(campaignId: string, orgId: string) {
    return this._post.model.post.findMany({
      where: {
        campaignId,
        organizationId: orgId,
        state: State.DRAFT,
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { publishDate: 'asc' },
      include: {
        integration: { select: { id: true, name: true, providerIdentifier: true, picture: true } },
      },
    });
  }

  getCampaignPosts(campaignId: string, orgId: string) {
    return this._post.model.post.findMany({
      where: {
        campaignId,
        organizationId: orgId,
        deletedAt: null,
        parentPostId: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { publishDate: 'desc' },
      include: {
        integration: { select: { id: true, name: true, providerIdentifier: true, picture: true } },
      },
    });
  }

  async updateApprovalStatus(
    id: string,
    orgId: string,
    status: 'pending' | 'approved' | 'rejected',
    approvedById?: string
  ) {
    return this._post.model.post.updateMany({
      where: { id, organizationId: orgId, state: State.DRAFT },
      data: {
        approvalStatus: status,
        approvedById: status === 'approved' ? approvedById : null,
        approvedAt: status === 'approved' ? new Date() : null,
      },
    });
  }

  async setPostCampaign(id: string, orgId: string, campaignId: string | null) {
    return this._post.model.post.updateMany({
      where: { id, organizationId: orgId },
      data: { campaignId },
    });
  }

  getUpcomingPosts(orgId: string, limit: number) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        state: State.QUEUE,
        publishDate: { gte: dayjs.utc().toDate() },
        deletedAt: null,
        parentPostId: null,
        intervalInDays: null,
        integration: { deletedAt: null, organizationId: orgId },
      },
      orderBy: { publishDate: 'asc' },
      take: limit,
      select: {
        id: true,
        content: true,
        publishDate: true,
        integration: {
          select: {
            name: true,
            providerIdentifier: true,
            picture: true,
          },
        },
      },
    });
  }
}
