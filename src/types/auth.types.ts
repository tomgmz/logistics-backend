export type UserRole =
  | 'admin'
  | 'general_manager'
  | 'fleet_manager'
  | 'operations_manager'
  | 'it_admin'
  | 'driver'
  | 'client'

export type Platform = 'web' | 'mobile'

export interface AuthStatusResponse {
  locked: boolean
  permanent?: boolean
  locked_until?: string
  /**
   * Seconds left on a temporary lock, counted on the server. Screens count down
   * from this, not from locked_until: a device clock that is minutes off made a
   * 3-minute lock show 5:50 (2026-12-06). locked_until stays for old app builds.
   */
  locked_seconds?: number
  // No role: asked before sign-in, it told strangers which address was the IT
  // Administrator's (security review 2026-11-19). See getAuthStatus.
}

export interface OtpCode {
  id: string
  user_id: string
  email: string
  code_hash?: string
  expires_at: Date
  used: boolean
  attempts: number
  blocked_until?: Date
  created_at: Date
}

export interface UserSession {
  id: string
  user_id: string
  token: string
  refresh_token?: string
  device_info?: string | null
  created_at: Date
  last_active_at: Date
  expires_at: Date
  refresh_expires_at?: Date
  token_version?: number

  /**
   * The owning user's live entitlement, joined in by findActiveSession.
   *
   * Authentication reads status and role from here rather than from the JWT,
   * so a deactivation or a demotion takes effect on the next request instead
   * of at the end of the current access token's 15 minutes.
   */
  users?: { status: string; role: string } | null
}

export interface AuthUser {
  user_id:    string
  email:      string
  first_name: string | null
  last_name:  string | null
  role:       UserRole
  status:     string
  failed_login_attempts?: number
  lockup_count?:          number
  locked_until?:          Date | null
  must_change_password?:  boolean
  temp_password_expires_at?: string | null
  /** Why must_change_password is on: null = a new account, 'it_reset' = the IT Administrator reset it. */
  must_change_reason?: 'it_reset' | null
  /** After an IT Administrator reset: the next password sign-in also needs the emailed code. */
  reset_code_required?: boolean

  clients?: {
    client_id:       string
    company_name:    string | null
    billing_address: string | null
  } | null

  drivers?: {
    driver_id:        string
    license_number:   string
    license_expiry:   string
    status:           string
  } | null
}

export interface LoginHistory {
  id: string
  user_id?: string
  email: string
  device_info?: string
  user_agent?: string
  attempt_status: 'success' | 'failed_otp' | 'failed_locked' | 'failed_inactive' | 'failed_permanently_locked'
  failure_reason?: string
  created_at: Date
}

export interface TrustedDevice {
  id: string
  user_id: string
  device_fingerprint: string
  device_name?: string
  last_used_at: Date
  trust_score: number
  is_trusted: boolean
  created_at: Date
}

export interface RequestOtpInput {
  email: string
}

export interface VerifyOtpInput {
  email: string
  code: string
  device_info?: string
  platform?: Platform
}

export interface RefreshTokenInput {
  refreshToken: string
}

export interface AuthResponse {
  accessToken: string
  refreshToken: string
  accessExpiresAt: string
  refreshExpiresAt: string
  user: AuthUser
  portalUrl: string
}

export interface RefreshTokenResponse {
  accessToken: string
  accessExpiresAt: string
}