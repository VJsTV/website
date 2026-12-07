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

// Contact-person names are shown in public issues as first name + last
// initial ("Jane Doe" -> "Jane D."). Single-word names stay as given.
// Not for artist/collective credits or company names, which are public.
export function maskName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  const last = parts[parts.length - 1];
  return parts[0] + " " + last.charAt(0).toUpperCase() + ".";
}

// opts: { subject, heading, name, details: [[label, value], ...] }
//   name - the contact person's full name; it goes only into the private
//          inbox email, next to the full address.
// Returns { sent, label, line }:
//   sent  - true when the inbox email was handed to SEB (or no address given).
//           Handlers return it to the client as `contact_saved`; when false
//           the issue is still filed (masked, needs-contact) and the client
//           must ask the submitter to email the inbox quoting the reference,
//           because the full address was not stored anywhere.
//   label - "needs-contact" when the send failed, otherwise null
//   line  - the "**Email:** ..." markdown line for the public issue
export async function sendFullContact(env, email, opts) {
  const o = opts || {};
  const addr = String(email || "").trim();
  if (!addr) {
    return { sent: true, label: null, line: "**Email:** N/A" };
  }
  const fullName = String(o.name || "").trim();
  const html = (o.details || []).map(function (d) {
    return "<p>" + escapeHtml(d[0]) + ": " + escapeHtml(d[1] === undefined || d[1] === null ? "" : d[1]) + "</p>";
  }).join("") +
    (fullName ? "<p>Contact name: " + escapeHtml(fullName) + "</p>" : "") +
    "<p>Contact email: " + escapeHtml(addr) + "</p>";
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
