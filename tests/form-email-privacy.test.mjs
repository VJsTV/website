// tests/form-email-privacy.test.mjs
// ---------------------------------------------------------------------------
// VJsTV/website is a public repository, so form handlers must never write a
// submitter's full email address into a GitHub issue. Every handler that
// files an issue (submit, booking, partner, report) uses the shared
// functions/_lib/contact.js helper:
//   - the issue body carries the masked address only (j***@e***.com),
//   - the full address is emailed to env.SUBMISSIONS_INBOX || submit@vjstv.com
//     through the SEB send_email binding,
//   - the issue gets a `needs-contact` label only when that send fails.
// Everything else (titles, labels, tier, booking confirmation email) is
// unchanged and asserted here.
//
// Deterministic and offline: fetch is stubbed, SEB is a fake, and
// `cloudflare:email` resolves to an in-memory stub. Nothing is sent and no
// issue is created.
// ---------------------------------------------------------------------------
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { register } from "node:module";

const EMAIL_STUB = "export class EmailMessage { constructor(from, to, raw) { this.from = from; this.to = to; this.raw = raw; } }";
const LOADER =
  "export async function resolve(spec, ctx, next) {" +
  "  if (spec === 'cloudflare:email') return { url: " + JSON.stringify("data:text/javascript," + encodeURIComponent(EMAIL_STUB)) + ", shortCircuit: true };" +
  "  return next(spec, ctx);" +
  "}";
register("data:text/javascript," + encodeURIComponent(LOADER), import.meta.url);

import { handle as handleBooking } from "../functions/api/booking.js";
import { handle as handlePartner } from "../functions/api/partner.js";
import { handle as handleReport } from "../functions/api/report.js";
import { sendFullContact, contactInbox, DEFAULT_SUBMISSIONS_INBOX, maskName } from "../functions/_lib/contact.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let calls;
let realFetch;
beforeEach(function () {
  calls = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = async function (url, init) {
    const u = String(url);
    calls.push({ url: u, init: init });
    if (u === "https://api.github.com/repos/VJsTV/website/issues") {
      return new Response(JSON.stringify({ id: 1, number: 77, html_url: "https://github.com/VJsTV/website/issues/77" }), {
        status: 201, headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error("Unexpected network call in test: " + u);
  };
});
afterEach(function () { globalThis.fetch = realFetch; });

function fakeSEB(fail) {
  const sent = [];
  return {
    sent: sent,
    send: async function (msg) {
      if (fail) throw new Error("send failed");
      sent.push(msg);
    },
  };
}
function mimeHtml(raw) {
  const m = String(raw).match(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=]+)\r\n/);
  return m ? Buffer.from(m[1], "base64").toString("utf8") : "";
}
function env(extra) {
  return Object.assign({ GITHUB_TOKEN: "test-token", ALLOW_PREVIEW_ORIGINS: "1" }, extra || {});
}
function post(pathname, body) {
  return new Request("http://localhost" + pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Origin": "http://localhost:4000", "CF-Connecting-IP": "203.0.113.7" },
    body: JSON.stringify(body),
  });
}
function issue() {
  const gh = calls.filter(function (c) { return c.url.indexOf("api.github.com") !== -1; });
  assert.equal(gh.length, 1, "exactly one GitHub issue request");
  return JSON.parse(gh[0].init.body);
}
function assertNoFullName(iss, fullName) {
  const last = fullName.split(/\s+/).pop();
  assert.equal(iss.title.indexOf(last), -1, "surname must not be in the public issue title");
  assert.equal(iss.body.indexOf(last), -1, "surname must not be in the public issue body");
}
function assertNoFullEmail(iss, email) {
  assert.equal(iss.body.indexOf(email), -1, "full address must not be in the public issue body");
  assert.equal(iss.title.indexOf(email), -1, "full address must not be in the issue title");
}

describe("shared contact helper", function () {
  test("maskName: first name + last initial; single-word names as given", function () {
    assert.equal(maskName("Jane Doe"), "Jane D.");
    assert.equal(maskName("  Jean-Luc   van der berg "), "Jean-Luc B.");
    assert.equal(maskName("Cher"), "Cher");
    assert.equal(maskName(""), "");
    assert.equal(maskName(undefined), "");
  });
  test("full name goes only into the inbox email, next to the full address", async function () {
    const seb = fakeSEB();
    await sendFullContact({ SEB: seb }, "jane.doe@example.com", { name: "Jane Doe", details: [] });
    const html = mimeHtml(seb.sent[0].raw);
    assert.match(html, /Contact name: Jane Doe/);
    assert.match(html, /Contact email: jane\.doe@example\.com/);
  });
  test("defaults to submit@vjstv.com and honours SUBMISSIONS_INBOX", function () {
    assert.equal(DEFAULT_SUBMISSIONS_INBOX, "submit@vjstv.com");
    assert.equal(contactInbox({}), "submit@vjstv.com");
    assert.equal(contactInbox({ SUBMISSIONS_INBOX: "x@y.org" }), "x@y.org");
  });
  test("sent -> masked line, no label; failed -> needs-contact; empty -> N/A, nothing sent", async function () {
    const seb = fakeSEB();
    const ok = await sendFullContact({ SEB: seb }, "jane.doe@example.com", { subject: "s", heading: "h", details: [["A", "<b>"]] });
    assert.equal(ok.sent, true);
    assert.equal(ok.label, null);
    assert.match(ok.line, /^\*\*Email:\*\* j\*\*\*@e\*\*\*\.com \(full address sent/);
    assert.match(mimeHtml(seb.sent[0].raw), /A: &lt;b&gt;/, "details are HTML-escaped");
    const bad = await sendFullContact({ SEB: fakeSEB(true) }, "jane.doe@example.com", {});
    assert.equal(bad.label, "needs-contact");
    assert.equal(bad.line.indexOf("jane.doe@example.com"), -1);
    const none = await sendFullContact({ SEB: seb }, "", {});
    assert.deepEqual(none, { sent: true, label: null, line: "**Email:** N/A" });
    assert.equal(seb.sent.length, 1);
  });
  test("every issue-filing handler uses the helper and never prints a raw email", function () {
    ["submit", "booking", "partner", "report"].forEach(function (name) {
      const src = readFileSync(path.join(ROOT, "functions/api/" + name + ".js"), "utf8");
      assert.match(src, /import \{ sendFullContact(, maskName)? \} from "\.\.\/_lib\/contact\.js";/, name);
      assert.match(src, /contact\.line,/, name);
      assert.match(src, /if \(contact\.label\) labels\.push\(contact\.label\);/, name);
      assert.doesNotMatch(src, /"\*\*Email:\*\* " \+/, name + " must not build an Email line from the raw address");
      if (name !== "submit") {
        assert.match(src, /const publicName = maskName\(/, name + " masks the contact name");
        assert.doesNotMatch(src, /\\u2013 " \+ (contactName|reporterName)|\(company \|\| fullName\);/, name + " title must use the masked name");
      }
    });
  });
});

describe("/api/booking", function () {
  const BOOKING = {
    profile_type: "artist", subject: "VJ Kai", service_type: "Live VJ set", event_name: "Night Shift",
    event_date: "March 2027", contact_name: "Sam Okonkwo", contact_email: "sam.booker@example.com", organisation: "Club X",
  };

  test("masked in issue, full address to inbox, confirmation still emailed to the booker", async function () {
    const seb = fakeSEB();
    const res = await handleBooking(post("/api/booking", BOOKING), env({ SEB: seb }));
    assert.equal(res.status, 201);
    assert.equal((await res.clone().json()).contact_saved, true, "contact_saved");
    const iss = issue();
    assertNoFullEmail(iss, "sam.booker@example.com");
    assert.equal(iss.title, "[BOOKING REQUEST] VJ Kai – Sam O.");
    assertNoFullName(iss, "Sam Okonkwo");
    assert.match(iss.body, /\*\*Name:\*\* Sam O\./);
    assert.match(iss.body, /\*\*Organisation:\*\* Club X/, "organisation unchanged");
    assert.deepEqual(iss.labels, ["booking"]);
    assert.match(iss.body, /### Booker Details/);
    assert.match(iss.body, /\*\*Email:\*\* s\*\*\*@e\*\*\*\.com \(full address sent to the submissions inbox/);
    assert.equal(seb.sent.length, 2, "inbox email + booker confirmation");
    assert.equal(seb.sent[0].to, "submit@vjstv.com");
    assert.match(mimeHtml(seb.sent[0].raw), /Contact email: sam\.booker@example\.com/);
    assert.match(mimeHtml(seb.sent[0].raw), /Contact name: Sam Okonkwo/);
    assert.equal(seb.sent[1].to, "sam.booker@example.com", "confirmation to requester unchanged");
    assert.match(mimeHtml(seb.sent[1].raw), /Your enquiry has been received/);
    assert.match(mimeHtml(seb.sent[1].raw), /Hi <strong>Sam Okonkwo<\/strong>/, "private confirmation keeps the full name");
    assert.match(mimeHtml(seb.sent[1].raw), /Tracking reference: #77/);
  });

  test("studio profile keeps its label; failed send adds needs-contact", async function () {
    const res = await handleBooking(post("/api/booking", Object.assign({}, BOOKING, { profile_type: "studio" })), env({ SEB: fakeSEB(true) }));
    assert.equal(res.status, 201);
    assert.equal((await res.clone().json()).contact_saved, false, "contact_saved");
    const iss = issue();
    assertNoFullEmail(iss, "sam.booker@example.com");
    assert.equal(iss.title, "[STUDIO ENQUIRY] VJ Kai – Sam O.");
    assertNoFullName(iss, "Sam Okonkwo");
    assert.deepEqual(iss.labels, ["studio-enquiry", "needs-contact"]);
  });

  test("missing SEB binding -> needs-contact, still masked", async function () {
    const res = await handleBooking(post("/api/booking", BOOKING), env());
    assert.equal(res.status, 201);
    assert.equal((await res.clone().json()).contact_saved, false, "contact_saved");
    const iss = issue();
    assertNoFullEmail(iss, "sam.booker@example.com");
    assert.ok(iss.labels.indexOf("needs-contact") !== -1);
  });

  test("validation unchanged: missing fields -> 400, nothing sent", async function () {
    const seb = fakeSEB();
    const res = await handleBooking(post("/api/booking", { contact_email: "a@b.co" }), env({ SEB: seb }));
    assert.equal(res.status, 400);
    assert.equal(seb.sent.length, 0);
    assert.equal(calls.length, 0);
  });
});

describe("/api/partner", function () {
  const PARTNER = { full_name: "Pat Lindqvist", company: "Acme Visuals", email: "pat@acme.example", tier: "Gold", message: "We would like to sponsor." };

  test("masked in issue, full address to inbox, title/tier/labels unchanged", async function () {
    const seb = fakeSEB();
    const res = await handlePartner(post("/api/partner", PARTNER), env({ SEB: seb }));
    assert.equal(res.status, 201);
    assert.equal((await res.clone().json()).contact_saved, true, "contact_saved");
    const iss = issue();
    assertNoFullEmail(iss, "pat@acme.example");
    assert.equal(iss.title, "SPONSORS & PARTNERS – Acme Visuals");
    assert.deepEqual(iss.labels, ["partnership"]);
    assert.match(iss.body, /\*\*Partnership Tier:\*\* Gold/);
    assert.match(iss.body, /\*\*Email:\*\* p\*\*\*@a\*\*\*\.example \(full address sent/);
    assert.equal(seb.sent.length, 1);
    assert.equal(seb.sent[0].to, "submit@vjstv.com");
    assert.match(mimeHtml(seb.sent[0].raw), /Contact email: pat@acme\.example/);
    assert.match(mimeHtml(seb.sent[0].raw), /Tier: Gold/);
    assert.match(mimeHtml(seb.sent[0].raw), /Contact name: Pat Lindqvist/);
    assertNoFullName(iss, "Pat Lindqvist");
    assert.match(iss.body, /\*\*Name:\*\* Pat L\./);
    assert.match(iss.body, /\*\*Company:\*\* Acme Visuals/, "company unchanged");
  });

  test("no company: title uses the masked contact name", async function () {
    const res = await handlePartner(post("/api/partner", Object.assign({}, PARTNER, { company: "" })), env({ SEB: fakeSEB() }));
    assert.equal(res.status, 201);
    const iss = issue();
    assert.equal(iss.title, "SPONSORS & PARTNERS – Pat L.");
    assertNoFullName(iss, "Pat Lindqvist");
  });

  test("custom inbox honoured; failed send -> needs-contact", async function () {
    const seb = fakeSEB();
    await handlePartner(post("/api/partner", PARTNER), env({ SEB: seb, SUBMISSIONS_INBOX: "partners@example.org" }));
    assert.equal(seb.sent[0].to, "partners@example.org");
    calls = [];
    const res = await handlePartner(post("/api/partner", PARTNER), env({ SEB: fakeSEB(true) }));
    assert.equal(res.status, 201);
    assert.equal((await res.clone().json()).contact_saved, false, "contact_saved");
    assert.deepEqual(issue().labels, ["partnership", "needs-contact"]);
  });

  test("moderation rejection -> 422, nothing sent", async function () {
    const seb = fakeSEB();
    const ai = { run: async function () { return { response: '{"approved": false, "reason": "spam", "confidence": 0.9}' }; } };
    const res = await handlePartner(post("/api/partner", PARTNER), env({ SEB: seb, AI: ai }));
    assert.equal(res.status, 422);
    assert.equal(seb.sent.length, 0);
    assert.equal(calls.length, 0);
  });
});

describe("/api/report", function () {
  const REPORT = { reporter_name: "Rae Moreau", reporter_email: "rae@example.com", description: "Broken video link.", project_title: "Neural Rave", project_url: "https://vjstv.com/projects/neural-rave/" };

  test("masked in issue, full address to inbox, title/labels unchanged", async function () {
    const seb = fakeSEB();
    const res = await handleReport(post("/api/report", REPORT), env({ SEB: seb }));
    assert.equal(res.status, 201);
    assert.equal((await res.clone().json()).contact_saved, true, "contact_saved");
    const iss = issue();
    assertNoFullEmail(iss, "rae@example.com");
    assert.equal(iss.title, "[Report] Neural Rave – Rae M.");
    assertNoFullName(iss, "Rae Moreau");
    assert.match(iss.body, /\*\*Reporter:\*\* Rae M\./);
    assert.match(mimeHtml(seb.sent[0].raw), /Contact name: Rae Moreau/);
    assert.deepEqual(iss.labels, ["report"]);
    assert.match(iss.body, /\*\*Email:\*\* r\*\*\*@e\*\*\*\.com \(full address sent/);
    assert.match(iss.body, /\*\*Project:\*\* \[Neural Rave\]\(https:\/\/vjstv\.com\/projects\/neural-rave\/\)/);
    assert.equal(seb.sent.length, 1);
    assert.match(mimeHtml(seb.sent[0].raw), /Contact email: rae@example\.com/);
  });

  test("email is optional: none given -> N/A, nothing sent, no needs-contact", async function () {
    const seb = fakeSEB();
    const res = await handleReport(post("/api/report", Object.assign({}, REPORT, { reporter_email: "" })), env({ SEB: seb }));
    assert.equal(res.status, 201);
    const iss = issue();
    assert.match(iss.body, /\*\*Email:\*\* N\/A/);
    assert.deepEqual(iss.labels, ["report"]);
    assert.equal(seb.sent.length, 0);
  });

  test("failed send -> needs-contact, still masked", async function () {
    const res = await handleReport(post("/api/report", REPORT), env({ SEB: fakeSEB(true) }));
    assert.equal(res.status, 201);
    assert.equal((await res.clone().json()).contact_saved, false, "contact_saved");
    const iss = issue();
    assertNoFullEmail(iss, "rae@example.com");
    assert.deepEqual(iss.labels, ["report", "needs-contact"]);
  });
});
