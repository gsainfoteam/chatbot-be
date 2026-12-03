import {
  pgTable,
  uuid,
  varchar,
  timestamp,
  pgEnum,
  jsonb,
  text,
  index,
  boolean,
  integer,
  date,
  uniqueIndex,
  check,
  vector,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

// Enums
export const widgetKeyStatusEnum = pgEnum('widget_key_status', [
  'ACTIVE',
  'REVOKED',
]);

export const messageRoleEnum = pgEnum('message_role', ['user', 'assistant']);

export const messageFeedbackRatingEnum = pgEnum('message_feedback_rating', [
  'GOOD',
  'BAD',
]);

export const adminRoleEnum = pgEnum('admin_role', ['SUPER_ADMIN', 'ADMIN']);

export const collaboratorRoleEnum = pgEnum('collaborator_role', ['VIEWER']);

export const collaboratorStatusEnum = pgEnum('collaborator_status', [
  'PENDING',
  'ACCEPTED',
]);

export const organizationRoleEnum = pgEnum('organization_role', [
  'MANAGER',
  'MEMBER',
]);

export const organizationMembershipStatusEnum = pgEnum(
  'organization_membership_status',
  ['PENDING', 'ACCEPTED'],
);

export const documentStatusEnum = pgEnum('document_status', [
  'uploading',
  'queued',
  'processing',
  'ready',
  'failed',
]);

export const documentSourceTypeEnum = pgEnum('document_source_type', [
  'pdf',
  'text',
]);

export const unansweredQuestionStatusEnum = pgEnum(
  'unanswered_question_status',
  ['open', 'resolved'],
);

export const suggestedQuestionSourceEnum = pgEnum('suggested_question_source', [
  'ADMIN',
  'AI',
]);

export const suggestedQuestionStatusEnum = pgEnum('suggested_question_status', [
  'PENDING',
  'APPROVED',
  'REJECTED',
]);

// Tables

/**
 * Admin 유저 테이블
 * - IDP 인증된 Admin 사용자 정보를 저장
 */
export const admins = pgTable(
  'admins',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    idpUuid: varchar('idp_uuid', { length: 255 }).notNull().unique(),
    email: varchar('email', { length: 255 }).notNull().unique(),
    name: varchar('name', { length: 255 }).notNull(),
    role: adminRoleEnum('role').notNull().default('ADMIN'),
    lastLoginAt: timestamp('last_login_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    idpUuidIdx: index('admins_idp_uuid_idx').on(table.idpUuid),
    emailIdx: index('admins_email_idx').on(table.email),
    normalizedEmailUnique: uniqueIndex('admins_normalized_email_unique').using(
      'btree',
      sql`lower(trim(${table.email}))`,
    ),
  }),
);

/**
 * 문서 관리 조직. 문서는 정확히 한 조직이 소유하며 다른 조직에 공유될 수 있다.
 */
export const organizations = pgTable(
  'organizations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 255 }).notNull().unique(),
    isDefault: boolean('is_default').notNull().default(false),
    createdByIdpUuid: varchar('created_by_idp_uuid', { length: 255 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    defaultOrganizationUnique: uniqueIndex(
      'organizations_single_default_unique',
    )
      .on(table.isDefault)
      .where(sql`${table.isDefault} = true`),
    createdByIdx: index('organizations_created_by_idp_uuid_idx').on(
      table.createdByIdpUuid,
    ),
  }),
);

/** 조직 초대와 수락된 멤버십을 함께 저장한다. */
export const organizationMemberships = pgTable(
  'organization_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    inviteeEmail: varchar('invitee_email', { length: 255 }).notNull(),
    memberIdpUuid: varchar('member_idp_uuid', { length: 255 }),
    role: organizationRoleEnum('role').notNull().default('MEMBER'),
    status: organizationMembershipStatusEnum('status')
      .notNull()
      .default('PENDING'),
    invitedByIdpUuid: varchar('invited_by_idp_uuid', {
      length: 255,
    }).notNull(),
    acceptedAt: timestamp('accepted_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    organizationIdx: index('organization_memberships_organization_id_idx').on(
      table.organizationId,
    ),
    memberLookupIdx: index(
      'organization_memberships_member_idp_uuid_status_idx',
    ).on(table.memberIdpUuid, table.status),
    pendingInviteIdx: index(
      'organization_memberships_invitee_email_status_idx',
    ).on(table.inviteeEmail, table.status),
    uniqueOrganizationEmail: uniqueIndex(
      'organization_memberships_organization_id_invitee_email_unique',
    )
      .on(table.organizationId, table.inviteeEmail)
      .where(sql`${table.status} = 'PENDING'`),
    uniqueOrganizationMember: uniqueIndex(
      'organization_memberships_organization_id_member_idp_uuid_unique',
    )
      .on(table.organizationId, table.memberIdpUuid)
      .where(sql`${table.memberIdpUuid} IS NOT NULL`),
  }),
);
/**
 * 위젯 키 테이블
 * - 위젯 인증에 사용되는 키 정보를 저장
 */
export const widgetKeys = pgTable(
  'widget_keys',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    secretKey: varchar('secret_key', { length: 255 }).notNull().unique(),
    status: widgetKeyStatusEnum('status').notNull().default('ACTIVE'),
    allowedDomains: jsonb('allowed_domains')
      .notNull()
      .$type<string[]>()
      .default([]),
    allowedAppIds: jsonb('allowed_app_ids')
      .notNull()
      .$type<string[]>()
      .default([]),
    createdByIdpUuid: varchar('created_by_idp_uuid', { length: 255 }),
    // 사용자 한 명이 최근 window초 동안 보낼 수 있는 질문 수 (둘 다 NULL이면 무제한)
    questionLimit: integer('question_limit'),
    questionLimitWindowSeconds: integer('question_limit_window_seconds'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    secretKeyIdx: index('widget_keys_secret_key_idx').on(table.secretKey),
    statusIdx: index('widget_keys_status_idx').on(table.status),
    createdByIdpUuidIdx: index('widget_keys_created_by_idp_uuid_idx').on(
      table.createdByIdpUuid,
    ),
    questionLimitCheck: check(
      'widget_keys_question_limit_check',
      // 한쪽만 NULL이면 BETWEEN이 NULL이 되어 CHECK를 통과하므로 IS NOT NULL을 명시한다.
      sql`(${table.questionLimit} IS NULL AND ${table.questionLimitWindowSeconds} IS NULL) OR (${table.questionLimit} IS NOT NULL AND ${table.questionLimitWindowSeconds} IS NOT NULL AND ${table.questionLimit} BETWEEN 1 AND 10000 AND ${table.questionLimitWindowSeconds} BETWEEN 60 AND 2592000)`,
    ),
  }),
);

/**
 * 위젯 키 협업자 테이블
 * - 이메일 기반으로 위젯 키 사용량 조회 권한 공유
 */
export const widgetKeyCollaborators = pgTable(
  'widget_key_collaborators',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    widgetKeyId: uuid('widget_key_id')
      .notNull()
      .references(() => widgetKeys.id, { onDelete: 'cascade' }),
    inviteeEmail: varchar('invitee_email', { length: 255 }).notNull(),
    inviteeIdpUuid: varchar('invitee_idp_uuid', { length: 255 }),
    role: collaboratorRoleEnum('role').notNull().default('VIEWER'),
    status: collaboratorStatusEnum('status').notNull().default('PENDING'),
    invitedByIdpUuid: varchar('invited_by_idp_uuid', {
      length: 255,
    }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    widgetKeyIdIdx: index('widget_key_collaborators_widget_key_id_idx').on(
      table.widgetKeyId,
    ),
    inviteeEmailIdx: index('widget_key_collaborators_invitee_email_idx').on(
      table.inviteeEmail,
    ),
    inviteeIdpUuidIdx: index(
      'widget_key_collaborators_invitee_idp_uuid_idx',
    ).on(table.inviteeIdpUuid),
    uniqueWidgetKeyInvitee: uniqueIndex(
      'widget_key_collaborators_widget_key_id_invitee_email_unique',
    ).on(table.widgetKeyId, table.inviteeEmail),
  }),
);

/**
 * 세션 테이블
 * - 위젯에서 발급받은 세션 토큰 정보를 저장
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    widgetKeyId: uuid('widget_key_id')
      .notNull()
      .references(() => widgetKeys.id, { onDelete: 'cascade' }),
    sessionToken: text('session_token').notNull().unique(),
    channel: varchar('channel', { length: 16 }).notNull().default('widget'),
    pageUrl: varchar('page_url', { length: 2048 }).notNull(),
    // 위젯·앱이 보낸 clientId의 해시. 같은 값이면 세션이 달라도 같은 사용자로 센다
    endUserKey: varchar('end_user_key', { length: 64 }),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    sessionTokenIdx: index('sessions_session_token_idx').on(table.sessionToken),
    widgetKeyIdIdx: index('sessions_widget_key_id_idx').on(table.widgetKeyId),
    expiresAtIdx: index('sessions_expires_at_idx').on(table.expiresAt),
    channelCheck: check(
      'sessions_channel_check',
      sql`${table.channel} IN ('widget', 'platform')`,
    ),
    // clientId를 보낸 세션만 담는다. 해시에 위젯 키가 들어 있어 이 열만으로 찾을 수 있다.
    endUserKeyIdx: index('sessions_end_user_key_idx')
      .on(table.endUserKey)
      .where(sql`${table.endUserKey} IS NOT NULL`),
  }),
);

/**
 * resource-center 업로드 응답 메타데이터 타입
 * (resource_name, status, queued_for_processing, message_id, gcs_path 등)
 */
export type UploadedResourceMetadata = Record<string, unknown>;

/**
 * 업로드 리소스 테이블
 * - super_admin이 resource-center에 업로드한 파일 메타데이터 기록
 */
export const uploadedResources = pgTable(
  'uploaded_resources',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    title: varchar('title', { length: 512 }).notNull(),
    metadata: jsonb('metadata').$type<UploadedResourceMetadata>().notNull(),
    uploadedByIdpUuid: varchar('uploaded_by_idp_uuid', {
      length: 255,
    }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    uploadedByIdpUuidIdx: index(
      'uploaded_resources_uploaded_by_idp_uuid_idx',
    ).on(table.uploadedByIdpUuid),
    isActiveIdx: index('uploaded_resources_is_active_idx').on(table.isActive),
    createdAtIdx: index('uploaded_resources_created_at_idx').on(
      table.createdAt,
    ),
  }),
);

/**
 * 지식 문서 테이블 (ingestion)
 * - Admin 업로드 후 비동기 Pass1/2 처리 상태와 메타를 저장
 * - source_type=pdf: GCS 원본 PDF를 Pass1(페이지→마크다운)부터 처리
 * - source_type=text: 관리자가 직접 입력한 source_text를 Pass2부터 처리
 */
export const documents = pgTable(
  'documents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    title: varchar('title', { length: 512 }).notNull(),
    resourceName: varchar('resource_name', { length: 512 }).notNull(),
    summary: text('summary'),
    sourceType: documentSourceTypeEnum('source_type').notNull().default('pdf'),
    sourceText: text('source_text'),
    gcsPdfPath: varchar('gcs_pdf_path', { length: 1024 }),
    status: documentStatusEnum('status').notNull().default('queued'),
    errorMessage: text('error_message'),
    processingToken: uuid('processing_token'),
    uploadedByIdpUuid: varchar('uploaded_by_idp_uuid', {
      length: 255,
    }).notNull(),
    ownerOrganizationId: uuid('owner_organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    processedAt: timestamp('processed_at'),
    lastReprocessedAt: timestamp('last_reprocessed_at'),
    expiresAt: timestamp('expires_at'),
  },
  (table) => ({
    resourceNameActiveUnique: uniqueIndex(
      'documents_resource_name_active_unique',
    )
      .on(table.resourceName)
      .where(sql`${table.isActive} = true`),
    statusIdx: index('documents_status_idx').on(table.status),
    uploadedByIdpUuidIdx: index('documents_uploaded_by_idp_uuid_idx').on(
      table.uploadedByIdpUuid,
    ),
    ownerOrganizationIdIdx: index('documents_owner_organization_id_idx').on(
      table.ownerOrganizationId,
    ),
    isActiveIdx: index('documents_is_active_idx').on(table.isActive),
    createdAtIdx: index('documents_created_at_idx').on(table.createdAt),
    expiresAtIdx: index('documents_expires_at_idx').on(table.expiresAt),
    sourcePresent: check(
      'documents_source_present',
      sql`(${table.sourceType} = 'pdf' AND ${table.gcsPdfPath} IS NOT NULL) OR (${table.sourceType} = 'text' AND ${table.sourceText} IS NOT NULL)`,
    ),
  }),
);

/** text-embedding-3-large 네이티브 차원. 모델 변경 시 마이그레이션 + 전체 재임베딩 필요. */
export const CHUNK_EMBEDDING_DIMENSIONS = 3072;

export const documentChunks = pgTable(
  'document_chunks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    path: varchar('path', { length: 1024 }).notNull(),
    description: text('description').notNull().default(''),
    content: text('content').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    embedding: vector('embedding', {
      dimensions: CHUNK_EMBEDDING_DIMENSIONS,
    }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    documentIdIdx: index('document_chunks_document_id_idx').on(
      table.documentId,
    ),
    documentSortIdx: index('document_chunks_document_sort_idx').on(
      table.documentId,
      table.sortOrder,
    ),
    pathIdx: index('document_chunks_path_idx').on(table.path),
    missingEmbeddingIdx: index('document_chunks_missing_embedding_idx')
      .on(table.id)
      .where(sql`${table.embedding} IS NULL`),
    documentPathUnique: uniqueIndex(
      'document_chunks_document_id_path_unique',
    ).on(table.documentId, table.path),
  }),
);

/** 조직에 문서를 공유한다. 소유 조직에 대한 공유 행은 서비스에서 금지한다. */
export const documentOrganizationShares = pgTable(
  'document_organization_shares',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    sharedByIdpUuid: varchar('shared_by_idp_uuid', { length: 255 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    documentIdx: index('document_organization_shares_document_id_idx').on(
      table.documentId,
    ),
    organizationIdx: index(
      'document_organization_shares_organization_id_idx',
    ).on(table.organizationId),
    uniqueDocumentOrganization: uniqueIndex(
      'document_organization_shares_document_id_organization_id_unique',
    ).on(table.documentId, table.organizationId),
  }),
);

/** 문서 소유권 이전 감사 로그. 정상 애플리케이션 흐름에서는 append-only이다. */
export const documentOwnershipTransfers = pgTable(
  'document_ownership_transfers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'restrict' }),
    sourceOrganizationId: uuid('source_organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    targetOrganizationId: uuid('target_organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    actorIdpUuid: varchar('actor_idp_uuid', { length: 255 }).notNull(),
    transferredAt: timestamp('transferred_at').notNull().defaultNow(),
  },
  (table) => ({
    documentIdx: index('document_ownership_transfers_document_id_idx').on(
      table.documentId,
    ),
    sourceOrganizationIdx: index(
      'document_ownership_transfers_source_organization_id_idx',
    ).on(table.sourceOrganizationId),
    targetOrganizationIdx: index(
      'document_ownership_transfers_target_organization_id_idx',
    ).on(table.targetOrganizationId),
  }),
);

/**
 * 메시지 테이블
 * - 채팅 메시지를 저장
 */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    role: messageRoleEnum('role').notNull(),
    content: text('content').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => ({
    sessionIdIdx: index('messages_session_id_idx').on(table.sessionId),
    createdAtIdx: index('messages_created_at_idx').on(table.createdAt),
    sessionCreatedIdx: index('messages_session_created_idx').on(
      table.sessionId,
      table.createdAt,
    ),
  }),
);

/**
 * 메시지 피드백 테이블
 * - assistant 답변에 대한 현재 문제 해결 여부 피드백을 저장
 */
export const messageFeedbacks = pgTable(
  'message_feedbacks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    rating: messageFeedbackRatingEnum('rating').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    messageIdUnique: uniqueIndex('message_feedbacks_message_id_unique').on(
      table.messageId,
    ),
    ratingCreatedAtIdx: index('message_feedbacks_rating_created_at_idx').on(
      table.rating,
      table.createdAt,
    ),
  }),
);

/**
 * 일별 사용량 집계 테이블
 * - 위젯 키·날짜·도메인별 토큰/요청 수 및 답변/BAD 답변 수를 실시간 누적
 * - 대시보드 조회(토큰·요청·문제 해결률 포함) 시 messages 테이블을 스캔하지 않고 이 테이블만 사용
 * - total_answers: assistant 답변이 저장될 때마다 +1 (답변 생성 날짜 기준)
 * - bad_answers: BAD 피드백이 달린 답변 수 (피드백 delta로 조정, 답변 생성 날짜 기준)
 */
export const usageDaily = pgTable(
  'usage_daily',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    widgetKeyId: uuid('widget_key_id')
      .notNull()
      .references(() => widgetKeys.id, { onDelete: 'cascade' }),
    date: date('date', { mode: 'string' }).notNull(),
    domain: varchar('domain', { length: 512 }).notNull(),
    totalTokens: integer('total_tokens').notNull().default(0),
    totalRequests: integer('total_requests').notNull().default(0),
    totalAnswers: integer('total_answers').notNull().default(0),
    badAnswers: integer('bad_answers').notNull().default(0),
  },
  (table) => ({
    widgetKeyDateIdx: index('usage_daily_widget_key_date_idx').on(
      table.widgetKeyId,
      table.date,
    ),
    uniqueWidgetKeyDateDomain: uniqueIndex(
      'usage_daily_widget_key_id_date_domain_unique',
    ).on(table.widgetKeyId, table.date, table.domain),
    totalAnswersNonNegative: check(
      'usage_daily_total_answers_non_negative',
      sql`${table.totalAnswers} >= 0`,
    ),
    badAnswersNonNegative: check(
      'usage_daily_bad_answers_non_negative',
      sql`${table.badAnswers} >= 0`,
    ),
    badAnswersLteTotal: check(
      'usage_daily_bad_answers_lte_total',
      sql`${table.badAnswers} <= ${table.totalAnswers}`,
    ),
  }),
);

/**
 * 미답변 질문 테이블
 * - 참고 문서 0개로 답변된 질문을 위젯 키·정규화 질문 단위로 누적
 * - 관리자가 질문별로 지식 문서를 등록하면 resolved_document_id로 연결
 */
export const unansweredQuestions = pgTable(
  'unanswered_questions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    widgetKeyId: uuid('widget_key_id')
      .notNull()
      .references(() => widgetKeys.id, { onDelete: 'cascade' }),
    question: text('question').notNull(),
    normalizedQuestion: text('normalized_question').notNull(),
    language: varchar('language', { length: 8 }).notNull(),
    occurrenceCount: integer('occurrence_count').notNull().default(1),
    status: unansweredQuestionStatusEnum('status').notNull().default('open'),
    lastSessionId: uuid('last_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    lastAnswerMessageId: uuid('last_answer_message_id').references(
      () => messages.id,
      { onDelete: 'set null' },
    ),
    resolvedDocumentId: uuid('resolved_document_id').references(
      () => documents.id,
      { onDelete: 'set null' },
    ),
    resolvedByIdpUuid: varchar('resolved_by_idp_uuid', { length: 255 }),
    resolvedAt: timestamp('resolved_at'),
    lastAskedAt: timestamp('last_asked_at').notNull().defaultNow(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    widgetKeyQuestionUnique: uniqueIndex(
      'unanswered_questions_widget_key_id_normalized_question_unique',
    ).on(table.widgetKeyId, table.normalizedQuestion),
    statusLastAskedIdx: index('unanswered_questions_status_last_asked_idx').on(
      table.status,
      table.lastAskedAt,
    ),
    lastAskedIdx: index('unanswered_questions_last_asked_at_idx').on(
      table.lastAskedAt,
    ),
    createdAtIdx: index('unanswered_questions_created_at_idx').on(
      table.createdAt,
    ),
    resolvedDocumentIdx: index(
      'unanswered_questions_resolved_document_id_idx',
    ).on(table.resolvedDocumentId),
    occurrenceCountPositive: check(
      'unanswered_questions_occurrence_count_positive',
      sql`${table.occurrenceCount} >= 1`,
    ),
  }),
);

/**
 * 추천 질문 테이블
 * - 첫 화면에 버튼으로 노출할 질문과, 그 질문에 매칭된 프롬프트를 저장
 * - source=AI는 주기 작업이 지글 공지에서 만든 후보, source=ADMIN은 관리자가 직접 등록
 * - 관리자가 검수해 APPROVED가 된 질문만 노출된다
 * - 위젯 키와 묶지 않는다. 추천 질문은 chatbot.gistory.me 한 곳에서만 쓰고, 위젯마다
 *   질문을 따로 둘 계획이 없다. 어느 화면에 띄울지는 FE가 정한다.
 */
export const suggestedQuestions = pgTable(
  'suggested_questions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** 버튼에 보이는 제목. 누르면 그대로 채팅 입력란에 들어간다. */
    question: text('question').notNull(),
    /** 같은 질문의 중복 등록을 막기 위한 키. question-normalizer와 같은 규칙. */
    normalizedQuestion: text('normalized_question').notNull(),
    /**
     * 버튼을 눌렀을 때 질문 대신 챗봇에 보낼 문장. 위젯에 질문과 한 쌍으로 내려간다.
     * AI 질문은 항상 있다(공지 번호·검색어로 에이전트를 그 공지로 유도한다).
     * 관리자 질문은 대개 학교 문서에 있는 내용이라 비워 둔다(null). 그러면 질문을 그대로 보낸다.
     */
    prompt: text('prompt'),
    source: suggestedQuestionSourceEnum('source').notNull().default('ADMIN'),
    /** 실제 출처 식별자. 새 출처 추가 시 DB enum 변경 없이 확장한다. */
    sourceProvider: text('source_provider').notNull().default('etc'),
    status: suggestedQuestionStatusEnum('status').notNull().default('PENDING'),
    /** 이 질문을 만들어 낸 지글 공지 id. 관리자가 직접 등록했으면 null. */
    noticeId: integer('notice_id'),
    /** 검수 화면에서 어떤 공지였는지 보여주기 위한 스냅샷. 공지가 바뀌어도 갱신하지 않는다. */
    noticeTitle: varchar('notice_title', { length: 500 }),
    createdByIdpUuid: varchar('created_by_idp_uuid', { length: 255 }),
    reviewedByIdpUuid: varchar('reviewed_by_idp_uuid', { length: 255 }),
    reviewedAt: timestamp('reviewed_at'),
    /**
     * 첫 화면에 띄울 수 있는 마지막 시각. null이면 무기한.
     * 관리자가 직접 등록할 때와 승인할 때 반드시 정한다(무기한도 명시적으로 고른다).
     * 승인 전 후보(PENDING)는 아직 정하지 않았으므로 null이다.
     */
    expiresAt: timestamp('expires_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    normalizedQuestionUnique: uniqueIndex(
      'suggested_questions_normalized_question_unique',
    ).on(table.normalizedQuestion),
    // 첫 화면 조회는 승인 상태·출처(관리자/AI)별로 나눠 뽑는다.
    servingIdx: index('suggested_questions_serving_idx').on(
      table.status,
      table.source,
    ),
    noticeIdIdx: index('suggested_questions_notice_id_idx').on(table.noticeId),
    questionLength: check(
      'suggested_questions_question_length',
      sql`char_length(${table.question}) BETWEEN 1 AND 100`,
    ),
  }),
);

/**
 * 공지 처리 장부
 * - 주기 작업이 "이 공지는 이미 처리했다"를 기록하는 용도. 공지 내용은 저장하지 않는다.
 * - 질문 생성이 끝난 공지만 기록한다. 예외로 끊긴 공지는 기록하지 않아 다음 주기에 다시 집는다.
 * - 질문이 0개 나온 공지도 행이 남아 다시 처리하지 않는다.
 * - notice_id 기본키 + ON CONFLICT DO NOTHING이라 배포 중 pod가 겹쳐도 깨지지 않는다.
 */
export const noticeQuestionIngestions = pgTable('notice_question_ingestions', {
  noticeId: integer('notice_id').primaryKey(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Relations
export const organizationsRelations = relations(organizations, ({ many }) => ({
  memberships: many(organizationMemberships),
  ownedDocuments: many(documents),
  documentShares: many(documentOrganizationShares),
  outgoingTransfers: many(documentOwnershipTransfers, {
    relationName: 'transferSourceOrganization',
  }),
  incomingTransfers: many(documentOwnershipTransfers, {
    relationName: 'transferTargetOrganization',
  }),
}));

export const organizationMembershipsRelations = relations(
  organizationMemberships,
  ({ one }) => ({
    organization: one(organizations, {
      fields: [organizationMemberships.organizationId],
      references: [organizations.id],
    }),
  }),
);

export const documentsRelations = relations(documents, ({ one, many }) => ({
  ownerOrganization: one(organizations, {
    fields: [documents.ownerOrganizationId],
    references: [organizations.id],
  }),
  chunks: many(documentChunks),
  organizationShares: many(documentOrganizationShares),
  ownershipTransfers: many(documentOwnershipTransfers),
}));

export const documentChunksRelations = relations(documentChunks, ({ one }) => ({
  document: one(documents, {
    fields: [documentChunks.documentId],
    references: [documents.id],
  }),
}));

export const documentOrganizationSharesRelations = relations(
  documentOrganizationShares,
  ({ one }) => ({
    document: one(documents, {
      fields: [documentOrganizationShares.documentId],
      references: [documents.id],
    }),
    organization: one(organizations, {
      fields: [documentOrganizationShares.organizationId],
      references: [organizations.id],
    }),
  }),
);

export const documentOwnershipTransfersRelations = relations(
  documentOwnershipTransfers,
  ({ one }) => ({
    document: one(documents, {
      fields: [documentOwnershipTransfers.documentId],
      references: [documents.id],
    }),
    sourceOrganization: one(organizations, {
      fields: [documentOwnershipTransfers.sourceOrganizationId],
      references: [organizations.id],
      relationName: 'transferSourceOrganization',
    }),
    targetOrganization: one(organizations, {
      fields: [documentOwnershipTransfers.targetOrganizationId],
      references: [organizations.id],
      relationName: 'transferTargetOrganization',
    }),
  }),
);

export const widgetKeysRelations = relations(widgetKeys, ({ many }) => ({
  sessions: many(sessions),
  usageDaily: many(usageDaily),
  collaborators: many(widgetKeyCollaborators),
}));

export const widgetKeyCollaboratorsRelations = relations(
  widgetKeyCollaborators,
  ({ one }) => ({
    widgetKey: one(widgetKeys, {
      fields: [widgetKeyCollaborators.widgetKeyId],
      references: [widgetKeys.id],
    }),
  }),
);

export const sessionsRelations = relations(sessions, ({ one, many }) => ({
  widgetKey: one(widgetKeys, {
    fields: [sessions.widgetKeyId],
    references: [widgetKeys.id],
  }),
  messages: many(messages),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  session: one(sessions, {
    fields: [messages.sessionId],
    references: [sessions.id],
  }),
  feedback: one(messageFeedbacks, {
    fields: [messages.id],
    references: [messageFeedbacks.messageId],
  }),
}));

export const messageFeedbacksRelations = relations(
  messageFeedbacks,
  ({ one }) => ({
    message: one(messages, {
      fields: [messageFeedbacks.messageId],
      references: [messages.id],
    }),
  }),
);

export const usageDailyRelations = relations(usageDaily, ({ one }) => ({
  widgetKey: one(widgetKeys, {
    fields: [usageDaily.widgetKeyId],
    references: [widgetKeys.id],
  }),
}));

export const unansweredQuestionsRelations = relations(
  unansweredQuestions,
  ({ one }) => ({
    widgetKey: one(widgetKeys, {
      fields: [unansweredQuestions.widgetKeyId],
      references: [widgetKeys.id],
    }),
    resolvedDocument: one(documents, {
      fields: [unansweredQuestions.resolvedDocumentId],
      references: [documents.id],
    }),
  }),
);

// Types
export type Admin = typeof admins.$inferSelect;
export type NewAdmin = typeof admins.$inferInsert;

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;

export type OrganizationMembership =
  typeof organizationMemberships.$inferSelect;
export type NewOrganizationMembership =
  typeof organizationMemberships.$inferInsert;
export type OrganizationRole = (typeof organizationRoleEnum.enumValues)[number];
export type OrganizationMembershipStatus =
  (typeof organizationMembershipStatusEnum.enumValues)[number];

export type UploadedResource = typeof uploadedResources.$inferSelect;
export type NewUploadedResource = typeof uploadedResources.$inferInsert;

export type Document = typeof documents.$inferSelect;
export type NewDocument = typeof documents.$inferInsert;
export type DocumentStatus = (typeof documentStatusEnum.enumValues)[number];
export type DocumentSourceType =
  (typeof documentSourceTypeEnum.enumValues)[number];

export type DocumentChunk = typeof documentChunks.$inferSelect;
export type NewDocumentChunk = typeof documentChunks.$inferInsert;

export type DocumentOrganizationShare =
  typeof documentOrganizationShares.$inferSelect;
export type NewDocumentOrganizationShare =
  typeof documentOrganizationShares.$inferInsert;

export type DocumentOwnershipTransfer =
  typeof documentOwnershipTransfers.$inferSelect;
export type NewDocumentOwnershipTransfer =
  typeof documentOwnershipTransfers.$inferInsert;

export type WidgetKey = typeof widgetKeys.$inferSelect;
export type NewWidgetKey = typeof widgetKeys.$inferInsert;

export type WidgetKeyCollaborator = typeof widgetKeyCollaborators.$inferSelect;
export type NewWidgetKeyCollaborator =
  typeof widgetKeyCollaborators.$inferInsert;

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;

export type MessageFeedback = typeof messageFeedbacks.$inferSelect;
export type NewMessageFeedback = typeof messageFeedbacks.$inferInsert;

export type UsageDaily = typeof usageDaily.$inferSelect;
export type NewUsageDaily = typeof usageDaily.$inferInsert;

export type UnansweredQuestion = typeof unansweredQuestions.$inferSelect;
export type NewUnansweredQuestion = typeof unansweredQuestions.$inferInsert;
export type UnansweredQuestionStatus =
  (typeof unansweredQuestionStatusEnum.enumValues)[number];

export type SuggestedQuestion = typeof suggestedQuestions.$inferSelect;
export type NewSuggestedQuestion = typeof suggestedQuestions.$inferInsert;
export type SuggestedQuestionSource =
  (typeof suggestedQuestionSourceEnum.enumValues)[number];
export type SuggestedQuestionStatus =
  (typeof suggestedQuestionStatusEnum.enumValues)[number];

export type NoticeQuestionIngestion =
  typeof noticeQuestionIngestions.$inferSelect;
export type NewNoticeQuestionIngestion =
  typeof noticeQuestionIngestions.$inferInsert;

// Recovery snapshots and append-only public events share the same row lock/transaction.
export const chatGenerations = pgTable(
  'chat_generations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    clientRequestId: uuid('client_request_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    kind: text('kind').$type<'chat' | 'regenerate'>().notNull(),
    originalAnswerMessageId: uuid('original_answer_message_id'),
    status: text('status')
      .$type<import('../chat/generations/generation.types').GenerationStatus>()
      .notNull()
      .default('queued'),
    userMessageId: uuid('user_message_id'),
    answerMessageId: uuid('answer_message_id'),
    text: text('text').notNull().default(''),
    sources: jsonb('sources')
      .$type<
        import('../chat/generations/generation.types').GenerationSource[]
      >()
      .notNull()
      .default([]),
    steps: jsonb('steps')
      .$type<import('../chat/agent/agent.types').AgentStep[]>()
      .notNull()
      .default([]),
    lastEventId: integer('last_event_id').notNull().default(0),
    error:
      jsonb('error').$type<
        import('../chat/generations/generation.types').GenerationError
      >(),
    owner: uuid('owner'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    deadline: timestamp('deadline', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    eventsExpireAt: timestamp('events_expire_at', { withTimezone: true }),
    purged: boolean('purged').notNull().default(false),
    eventsPurged: boolean('events_purged').notNull().default(false),
  },
  (table) => ({
    requestUnique: uniqueIndex('chat_generations_request_unique').on(
      table.sessionId,
      table.clientRequestId,
    ),
    activeSession: uniqueIndex('chat_generations_active_session')
      .on(table.sessionId)
      .where(sql`${table.status} in ('queued', 'running', 'cancelling')`),
    queue: index('chat_generations_queue_idx').on(
      table.status,
      table.createdAt,
    ),
    lease: index('chat_generations_lease_idx').on(table.leaseUntil),
    expiry: index('chat_generations_expiry_idx').on(table.expiresAt),
    validStatus: check(
      'chat_generations_status_check',
      sql`${table.status} in ('queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled')`,
    ),
    validKind: check(
      'chat_generations_kind_check',
      sql`${table.kind} in ('chat', 'regenerate')`,
    ),
  }),
);
// Keeping images off the snapshot row avoids reading multi-MiB data on SSE polls.
export const chatGenerationInputs = pgTable('chat_generation_inputs', {
  generationId: uuid('generation_id')
    .primaryKey()
    .references(() => chatGenerations.id, { onDelete: 'cascade' }),
  work: jsonb('work')
    .$type<import('../chat/generations/generation.types').GenerationWork>()
    .notNull(),
});
export const chatGenerationEvents = pgTable(
  'chat_generation_events',
  {
    generationId: uuid('generation_id')
      .notNull()
      .references(() => chatGenerations.id, { onDelete: 'cascade' }),
    eventId: integer('event_id').notNull(),
    type: text('type')
      .$type<
        import('../chat/generations/generation.types').GenerationEventType
      >()
      .notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    eventUnique: uniqueIndex('chat_generation_events_id_unique').on(
      table.generationId,
      table.eventId,
    ),
  }),
);
