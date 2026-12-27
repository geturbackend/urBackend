export interface UrBackendConfig {
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

export interface RequestOptions {
  body?: unknown;
  token?: string;
  isMultipart?: boolean;
  credentials?: RequestCredentials;
  headers?: Record<string, string>;
}

export interface QueryParams {
  page?: number;
  limit?: number;
  cursor?: string;
  sort?: string;
  fields?: string | string[];
  populate?: string | string[];
  expand?: string | string[];
  filter?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  limit: number;
  page?: number;
  cursor?: string | null;
  nextCursor?: string | null;
  hasMore: boolean;
}

export interface FetchAllPagesOptions {
  /** Maximum number of pages to fetch as a safety cap (default: 50). */
  maxPages?: number;
  /** Page size per request (default: 200, max: 1000). */
  pageSize?: number;
}

export interface SignUpPayload {
  email: string;
  password: string;
  username?: string;
  name?: string;
  [key: string]: unknown;
}

export interface LoginPayload {
  email: string;
  password: string;
}

export interface UpdateProfilePayload {
  username?: string;
  name?: string;
  [key: string]: unknown;
}

export interface ChangePasswordPayload {
  currentPassword: string;
  newPassword: string;
}

export interface VerifyEmailPayload {
  email: string;
  otp: string;
}

export interface ResendOtpPayload {
  email: string;
}

export interface RequestPasswordResetPayload {
  email: string;
}

export interface ResetPasswordPayload {
  email: string;
  otp: string;
  newPassword: string;
}

export interface SocialExchangePayload {
  token: string;
  rtCode: string;
}

export interface SocialExchangeResponse {
  refreshToken: string;
}

export interface AuthUser {
  _id: string;
  email: string;
  username?: string;
  name?: string;
  role?: string;
  [key: string]: unknown;
}

export interface AuthResponse {
  accessToken?: string;
  /** @deprecated use accessToken instead */
  token?: string;
  refreshToken?: string;
  expiresIn?: string;
  userId?: string;
  user?: AuthUser;
}

export interface DocumentData {
  _id: string;
  [key: string]: unknown;
}

export interface InsertPayload {
  [key: string]: unknown;
}

export interface UpdatePayload {
  [key: string]: unknown;
}

export interface AtomicUpdateOperators {
  $set?: Record<string, unknown>;
  $inc?: Record<string, number>;
  $unset?: Record<string, unknown> | string[];
  $push?: Record<string, unknown>;
  $pull?: Record<string, unknown>;
  $addToSet?: Record<string, unknown>;
}

export type PatchPayload = AtomicUpdateOperators & {
  [key: string]: unknown;
};

export interface SchemaField {
  key: string;
  type: string;
  required: boolean;
  unique?: boolean;
  ref?: string;
  items?: {
    type: string;
    fields?: SchemaField[];
  };
  fields?: SchemaField[];
}

export interface CollectionSchema {
  name: string;
  model: SchemaField[];
}

/**
 * Mail payload contract:
 * - Template mode: provide `templateId` or `templateName` (with optional `variables`).
 * - Direct mode: provide `subject` and at least one of `text` or `html`.
 */
export interface SendMailPayload {
  to: string | string[];
  variables?: Record<string, unknown>;
  templateId?: string;
  templateName?: string;
  subject?: string;
  text?: string;
  html?: string;
}

/**
 * Batch mail payload contract (`POST /api/mail/send-batch`):
 * Direct mode only — requires `subject` and at least one of `html` or `text`.
 * Template fields are not supported on batch sends.
 */
export type SendBatchMailPayload = {
  to: string | string[];
  replyTo?: string | string[];
  subject: string;
} & (
  | { html: string; text?: string }
  | { text: string; html?: string }
);

export interface SendMailResponse {
  id: string | null;
  provider: 'byok' | 'default';
  monthlyUsage: number;
  monthlyLimit: number;
}

export interface MailLogEntry {
  _id: string;
  resendEmailId?: string;
  to: string | string[];
  subject?: string;
  status?: string;
  usingByok?: boolean;
  sentAt?: string;
  [key: string]: unknown;
}

export interface MailLogsResponse {
  items: MailLogEntry[];
  total: number;
  page: number;
  limit: number;
}

export interface UploadResponse {
  url: string;
  path: string;
  provider: 'internal' | 'external';
  message?: string;
}

export interface ApiResponse<T> {
  data: T;
  success: boolean;
  message?: string;
}
