export interface ITAdmin {
  user_id:     string
  first_name:  string | null
  last_name:   string | null
  middle_name?: string | null
  suffix?:     string | null
  email:       string
  phone?:      string | null
  role:        'it_admin'
  status:      'active' | 'inactive' | 'archived'
  created_by?: string | null
  created_at?: Date
  updated_at?: Date
}

export interface CreateITAdminInput {
  first_name:  string
  last_name:   string
  middle_name?: string | null
  suffix?:     string | null
  email:       string
  phone?:      string
  created_by?: string
}

/** One row of it_admin_handovers. */
export interface ITAdminHandover {
  handover_id:        string
  outgoing_id:        string
  reason:             string
  started_at:         string
  render_due_at:      string
  successor_id:       string | null
  successor_added_at: string | null
  confirmed_at:       string | null
  ended_at:           string | null
  cancelled_at:       string | null
  created_by:         string | null
  /** Company Administrator who takes over if no successor confirms by render_due_at (2026-11-06). */
  standin_id?:           string | null
  standin_named_at?:     string | null
  /** Set by the render scheduler when the stand-in took over; the outgoing is archived then. */
  standin_activated_at?: string | null
}

/** The successor's details (added at the start of a handover or later). */
export interface ITAdminSuccessorInput {
  first_name:   string
  last_name:    string
  middle_name?: string | null
  suffix?:      string | null
  email:        string
  phone?:       string
  /** Bring back the archived IT Administrator who owns this email (2026-12-06). */
  reuse_archived?: boolean
}

/** Starting a handover: why, and the successor if one is already known. */
export interface StartHandoverInput {
  reason:      string
  successor?:  ITAdminSuccessorInput | null
}

export interface UpdateITAdminInput {
  first_name?:  string
  last_name?:   string
  middle_name?: string | null
  suffix?:      string | null
  email?:       string
  phone?:       string
}