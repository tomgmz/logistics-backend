import axios from 'axios'
import { logSystem } from '../../lib/log-system.js'
import { sendSupportReplyForward, supportInboxEmail } from '../../lib/mailer.js'
import { conversationNumberFrom, conversationRef, recordEmailReply } from './conversation.service.js'

/**
 * Emailed answers to support conversations (the Intercom "reply by email"
 * pattern; tickets were removed 2026-12-07, user).
 *
 * Conversation emails carry Reply-To: TICKET_REPLY_EMAIL, an address Resend
 * receives for us. Resend calls POST /api/webhooks/resend-inbound with
 * `email.received` (metadata only); the body is read from
 * GET /emails/receiving/{id}.
 *
 *   - The conversation is the [CHT-000123] in the subject.
 *   - From the client's account email (and not failing DMARC): added to the
 *     conversation, marked "by email". A closed conversation is never
 *     reopened: the email starts a follow-up conversation for the team.
 *   - Anything else (another address, no [CHT-…], no such conversation) is
 *     not added and is passed on to the support inbox, unless it already
 *     reached it.
 * A retried webhook is added once (support_messages.email_id is unique).
 * Nothing here throws.
 */

const RESEND_API = 'https://api.resend.com'
const BODY_MAX   = 4000

interface ReceivedEmail {
  id:              string
  from:            string
  to?:             string[] | null
  cc?:             string[] | null
  subject?:        string | null
  text?:           string | null
  html?:           string | null
  headers?:        Record<string, string> | null
  authentication?: { spf?: string; dkim?: string; dmarc?: string } | null
}

/** "Name <a@b.c>" or "a@b.c" → its parts, the address lower-cased. */
export function parseAddress(raw: string | null | undefined): { email: string; name: string | null } {
  const s = String(raw ?? '').trim()
  const m = s.match(/^(.*?)<([^>]+)>\s*$/)
  if (m) {
    const name = m[1].trim().replace(/^"|"$/g, '').trim()
    return { email: m[2].trim().toLowerCase(), name: name || null }
  }
  return { email: s.toLowerCase(), name: null }
}

function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<blockquote[\s\S]*$/i, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
}

/**
 * Only the new part of a reply: cut at the quoted history mail apps add
 * ("On … wrote:", "-----Original Message-----", an Outlook From:/Sent: block,
 * or "> " lines).
 */
export function newPartOf(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let cut = lines.length
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim()
    const next = (lines[i + 1] ?? '').trim()
    if (
      l.startsWith('>') ||
      /^-{2,}\s*original message\s*-{2,}$/i.test(l) ||
      /^on .+wrote:$/i.test(l) ||
      (/^on .+/i.test(l) && /wrote:$/i.test(next)) ||
      (/^from:\s.+/i.test(l) && /^(sent|date|to):\s/i.test(next)) ||
      /^_{5,}$/.test(l)
    ) { cut = i; break }
  }
  const fresh = lines.slice(0, cut).join('\n').trim()
  return (fresh || text.trim()).slice(0, BODY_MAX)
}

/**
 * Reading a received email needs a Resend key with Full access; a "Sending
 * access" key is refused ("This API key is restricted to only send emails",
 * 2026-11-19). RESEND_READ_API_KEY holds that key so the sending key can stay
 * restricted (least privilege); without it the sending key is tried.
 */
async function readReceived(emailId: string): Promise<ReceivedEmail> {
  const key = process.env.RESEND_READ_API_KEY?.trim() || process.env.RESEND_API_KEY
  const { data } = await axios.get<ReceivedEmail>(`${RESEND_API}/emails/receiving/${encodeURIComponent(emailId)}`, {
    headers: { Authorization: `Bearer ${key}` },
    timeout: 15_000,
  })
  return data
}

/** Handle one `email.received` event. Never throws. */
export async function handleInboundEmail(emailId: string): Promise<void> {
  try {
    if (!emailId) return
    const mail    = await readReceived(emailId)
    const sender  = parseAddress(mail.headers?.from ?? mail.from)
    const subject = mail.subject ?? ''
    const body    = newPartOf(mail.text ?? (mail.html ? htmlToText(mail.html) : ''))
    const inbox   = supportInboxEmail().toLowerCase()
    const recipients   = [...(mail.to ?? []), ...(mail.cc ?? [])].map((a) => parseAddress(a).email)
    const reachedInbox = recipients.includes(inbox)

    const chatNumber = conversationNumberFrom(subject)
    const result = chatNumber
      ? await recordEmailReply({
          number: chatNumber, senderEmail: sender.email, emailId, body,
          dmarcFailed: String(mail.authentication?.dmarc ?? '').toLowerCase() === 'fail',
        })
      : 'missing'
    if (result === 'added' || result === 'follow_up' || result === 'duplicate') return

    const reference = chatNumber ? conversationRef(chatNumber) : 'no conversation'
    logSystem({
      log_level: 'info', event_type: 'email_event', source: 'support-chat.inbound',
      message: chatNumber
        ? `An email about conversation ${reference} was not added (${
            result === 'not_client' ? "not from the client's account email" : 'no such conversation'
          }); passed on to the inbox.`
        : `An email reached the support reply address with no conversation number (subject "${subject.slice(0, 120)}"); passed on to the inbox.`,
    })
    if (!reachedInbox && sender.email !== inbox) {
      await sendSupportReplyForward({
        subject: subject || '(no subject)', reference, fromEmail: sender.email, fromName: sender.name, body,
        note: result === 'not_client' ? "It did not come from the client's account email." : null,
      })
    }
  } catch (err: any) {
    logSystem({
      log_level: 'error', event_type: 'email_event', source: 'support-chat.inbound',
      message: `Could not handle a support email (Resend email ${emailId}): ${err?.response?.data?.message ?? err?.message ?? String(err)}`,
    })
  }
}
