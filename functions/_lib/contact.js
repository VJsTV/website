import { sendEmail, emailTemplate } from "./email.js";
import { maskEmail } from "./validation.js";

// The VJsTV/website repository is public, so no form handler may write a
// submitter's full email address into a GitHub issue. Handlers call
// sendFullContact(): the full address goes to the private submissions inbox
// through the SEB send_email binding, and the issue only gets the masked
// address. The issue should carry `needs-contact` only when that send fails.
export const DEFAULT_SUBMISSIONS_INBOX = "submit@vjstv.com";

export function contactInbox(env) {
  return (env && env.SUBMISSIONS_INBOX) || DEFAULT_SUBMISSIONS_INBOX;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// opts: { subject, heading, details: [[label, value], ...] }
// Returns { sent, label, line }:
//   sent  - true when the inbox email was handed to SEB (or no address given)
//   label - "needs-contact" when the send failed, otherwise null
//   line  - the "**Email:** ..." markdown line for the public issue
export async function sendFullContact(env, email, opts) {
  const o = opts || {};
  const addr = String(email || "").trim();
  if (!addr) {
    return { sent: true, label: null, line: "**Email:** N/A" };
  }
  const html = (o.details || []).map(function (d) {
    return "<p>" + escapeHtml(d[0]) + ": " + escapeHtml(d[1] === undefined || d[1] === null ? "" : d[1]) + "</p>";
  }).join("") + "<p>Contact email: " + escapeHtml(addr) + "</p>";
  const sent = !!(await sendEmail(env, contactInbox(env), o.subject || "New form submission",
    emailTemplate(o.heading || "New form submission", html)));
  return {
    sent: sent,
    label: sent ? null : "needs-contact",
    line: "**Email:** " + maskEmail(addr) + (sent
      ? " (full address sent to the submissions inbox, not published here)"
      : " (full address NOT delivered: email send failed)"),
  };
}
