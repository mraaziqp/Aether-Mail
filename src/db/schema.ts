import { pgTable, text, boolean, timestamp, jsonb, bigint, integer, index, uniqueIndex, primaryKey } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';

export const accounts = pgTable('accounts', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull().default('google'),
  email_address: text('email_address').notNull().unique(),
  oauth_tokens: jsonb('oauth_tokens'),
  sync_status: text('sync_status').notNull().default('synced'),
  created_at: timestamp('created_at').defaultNow(),
  display_name: text('display_name'),
  last_synced_at: timestamp('last_synced_at'),
  last_sync_error: text('last_sync_error'),
  /** Cross-instance sync lock: a sync only runs while it holds an unexpired lease. */
  sync_lease_until: timestamp('sync_lease_until'),
});

export const emails = pgTable('emails', {
  id: text('id').primaryKey(),
  account_id: text('account_id')
    .notNull()
    .references(() => accounts.id, { onDelete: 'cascade' }),
  thread_id: text('thread_id').notNull(),
  subject: text('subject').notNull(),
  sender: text('sender').notNull(),
  body_snippet: text('body_snippet').notNull(),
  full_body: text('full_body').notNull(),
  category: text('category').notNull().default('work'), // 'urgent' | 'personal' | 'newsletter' | 'automated' | 'work' | 'financial'
  ai_summary: text('ai_summary').notNull(),
  requires_alert: boolean('requires_alert').notNull().default(false),
  is_read: boolean('is_read').notNull().default(false),
  received_at: timestamp('received_at').defaultNow(),
  /** RFC 5322 Message-ID header, used for reply threading. */
  message_id: text('message_id'),
  recipients: text('recipients'),
  /** 'inbound' | 'outbound' */
  direction: text('direction').notNull().default('inbound'),
  folder: text('folder'),
  has_attachments: boolean('has_attachments').notNull().default(false),
  /**
   * Outbound only. 'sent' (a transport accepted it), then from the provider:
   * 'delivered' | 'delivery_delayed' | 'bounced' | 'complained' | 'failed'.
   */
  delivery_status: text('delivery_status'),
  /** Bounce diagnostic or other provider detail for the latest status. */
  delivery_detail: text('delivery_detail'),
  delivery_updated_at: timestamp('delivery_updated_at'),
  /** The transport's own id (Resend email id), used to look the message up. */
  provider_message_id: text('provider_message_id'),
  /** Transport that accepted the message, e.g. 'Resend'. */
  transport: text('transport'),
}, (t) => [
  index('emails_received_at_idx').on(t.received_at),
  index('emails_account_received_idx').on(t.account_id, t.received_at),
  index('emails_category_idx').on(t.category),
  index('emails_thread_idx').on(t.thread_id),
  index('emails_provider_message_idx').on(t.provider_message_id),
  // The same message can legitimately sit in two connected mailboxes (sent to
  // contact@ and info@): dedupe per account, not globally.
  uniqueIndex('emails_account_message_uidx').on(t.account_id, t.message_id),
]);

/**
 * Incremental IMAP position per mailbox folder. With the last seen UID stored,
 * a sync with nothing new costs one STATUS command instead of re-downloading
 * the newest N messages every time.
 */
export const sync_state = pgTable('sync_state', {
  account_id: text('account_id')
    .notNull()
    .references(() => accounts.id, { onDelete: 'cascade' }),
  folder: text('folder').notNull(),
  uid_validity: bigint('uid_validity', { mode: 'number' }).notNull(),
  last_uid: bigint('last_uid', { mode: 'number' }).notNull().default(0),
  updated_at: timestamp('updated_at').defaultNow(),
}, (t) => [primaryKey({ columns: [t.account_id, t.folder] })]);

export const accountsRelations = relations(accounts, ({ many }) => ({
  emails: many(emails),
}));

export const emailsRelations = relations(emails, ({ one }) => ({
  account: one(accounts, {
    fields: [emails.account_id],
    references: [accounts.id],
  }),
}));

export const api_keys = pgTable('api_keys', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  key_hash: text('key_hash').notNull().unique(),
  prefix: text('prefix').notNull(),
  scopes: jsonb('scopes').$type<string[]>().notNull().default([]),
  last_used_at: timestamp('last_used_at'),
  created_at: timestamp('created_at').defaultNow(),
});

// --- Enterprise Self-Hosted Business Mail & Jarvis Infrastructure ---

export const domains = pgTable('domains', {
  id: text('id').primaryKey(),
  domain_name: text('domain_name').notNull().unique(),
  is_verified: boolean('is_verified').notNull().default(false),
  dkim_private_key: text('dkim_private_key').notNull(),
  dkim_public_key: text('dkim_public_key').notNull(),
  dns_mx_record: text('dns_mx_record').notNull(),
  dns_spf_record: text('dns_spf_record').notNull(),
  created_at: timestamp('created_at').defaultNow(),
});

export const mailboxes = pgTable('mailboxes', {
  id: text('id').primaryKey(),
  domain_id: text('domain_id')
    .notNull()
    .references(() => domains.id, { onDelete: 'cascade' }),
  email_address: text('email_address').notNull().unique(),
  password_hash: text('password_hash').notNull(),
  is_active: boolean('is_active').notNull().default(true),
  created_at: timestamp('created_at').defaultNow(),
});

export const agent_keys = pgTable('agent_keys', {
  id: text('id').primaryKey(),
  bot_name: text('bot_name').notNull(), // e.g., "Jarvis"
  key_hash: text('key_hash').notNull().unique(),
  scopes: jsonb('scopes').$type<string[]>().notNull().default([]), // super_admin, read_all, send_as_any
  last_active: timestamp('last_active'),
  created_at: timestamp('created_at').defaultNow(),
});

/**
 * Operator-configured NAS data storage target (data-only archive/sync; the
 * AetherMail application itself never runs on the NAS). Passwords are sealed
 * with AES-256-GCM under APP_SECRET via src/lib/secrets.ts.
 */
export const nas_storage_config = pgTable('nas_storage_config', {
  id: text('id').primaryKey(),
  protocol: text('protocol').notNull().default('sftp'), // 'sftp' | 'webdav' | 'local_mount'
  host: text('host').notNull().default(''),
  port: integer('port').notNull().default(22),
  username: text('username').notNull().default(''),
  password_enc: text('password_enc'),
  base_path: text('base_path').notNull().default('/share/Public/aethermail-data'),
  auto_sync: boolean('auto_sync').notNull().default(true),
  status: text('status').notNull().default('disconnected'), // 'connected' | 'disconnected' | 'error'
  last_connected_at: timestamp('last_connected_at'),
  last_synced_at: timestamp('last_synced_at'),
  last_sync_count: integer('last_sync_count').notNull().default(0),
  last_sync_bytes: bigint('last_sync_bytes', { mode: 'number' }).notNull().default(0),
  last_error: text('last_error'),
  updated_at: timestamp('updated_at').defaultNow(),
});

export const domainsRelations = relations(domains, ({ many }) => ({
  mailboxes: many(mailboxes),
}));

export const mailboxesRelations = relations(mailboxes, ({ one }) => ({
  domain: one(domains, {
    fields: [mailboxes.domain_id],
    references: [domains.id],
  }),
}));

export type Account = typeof accounts.$inferSelect;
export type NewAccount = typeof accounts.$inferInsert;
export type Email = typeof emails.$inferSelect;
export type NewEmail = typeof emails.$inferInsert;
export type ApiKey = typeof api_keys.$inferSelect;
export type NewApiKey = typeof api_keys.$inferInsert;

export type Domain = typeof domains.$inferSelect;
export type NewDomain = typeof domains.$inferInsert;
export type Mailbox = typeof mailboxes.$inferSelect;
export type NewMailbox = typeof mailboxes.$inferInsert;
export type AgentKey = typeof agent_keys.$inferSelect;
export type NewAgentKey = typeof agent_keys.$inferInsert;

export type SyncState = typeof sync_state.$inferSelect;
export type NasStorageConfig = typeof nas_storage_config.$inferSelect;

export type EmailCategory = 'urgent' | 'personal' | 'newsletter' | 'automated' | 'work' | 'financial' | 'spam';
