// tests/submissions.test.mjs
// ---------------------------------------------------------------------------
// Regressions for the marketplace / submissions audit (7 Dec 2026):
//   - /api/submit accepts submission_type "pack" with its own required
//     fields, validation, issue title prefix and "loop-pack" label, and runs
//     through the same guard (origin, turnstile, rate limit) and moderation
//     as project submissions. Project behaviour is unchanged.
//   - /submit has a labelled Project / Loop pack choice, every control is
//     labelled, the terms link points at /terms#submissions.
//   - Marketplace "Submit Your Pack" CTAs go to /submit/?type=pack.
//   - Pack specs (fps, formats, resolution, clip_count) render from the pack
//     front matter in the pack layout and the free-loops FAQ + JSON-LD.
//   - Pack page previews are honest about coverage and keyboard operable.
//
// Deterministic and offline: global fetch is stubbed, so no GitHub issue
// is ever created and no network request leaves the process.
// Run with: node --test 'tests/**/*.test.mjs'
// ---------------------------------------------------------------------------
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { register } from "node:module";

// _lib/email.js does `await import("cloudflare:email")`, which only exists in
// the Workers runtime. Resolve it to a tiny in-memory stand-in so the SEB
// binding can be faked here (no mail is sent).
const EMAIL_STUB = "export class EmailMessage { constructor(from, to, raw) { this.from = from; this.to = to; this.raw = raw; } }";
const LOADER =
  "export async function resolve(spec, ctx, next) {" +
  "  if (spec === 'cloudflare:email') return { url: " + JSON.stringify("data:text/javascript," + encodeURIComponent(EMAIL_STUB)) + ", shortCircuit: true };" +
  "  return next(spec, ctx);" +
  "}";
register("data:text/javascript," + encodeURIComponent(LOADER), import.meta.url);

import { handle, PACK_REQUIRED } from "../functions/api/submit.js";
import { maskEmail, parseClipCount, isAffirmative, missingFields } from "../functions/_lib/validation.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(path.join(ROOT, p), "utf8");

// ---------- handler harness ----------
const ORIGIN = "http://localhost:4000";
let calls;
let realFetch;

function ghIssueResponse() {
  return new Response(JSON.stringify({ id: 1, number: 4242, html_url: "https://github.com/VJsTV/website/issues/4242" }), {
    status: 201, headers: { "Content-Type": "application/json" },
  });
}

beforeEach(function () {
  calls = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = async function (url, init) {
    const u = String(url);
    calls.push({ url: u, init: init });
    if (u === "https://api.github.com/repos/VJsTV/website/issues") return ghIssueResponse();
    if (u.indexOf("challenges.cloudflare.com") !== -1) {
      return new Response(JSON.stringify({ success: false }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error("Unexpected network call in test: " + u);
  };
});
afterEach(function () { globalThis.fetch = realFetch; });

// Fake Cloudflare send_email binding: records messages, or throws to
// simulate a failed send. Nothing leaves the process.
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

// Decodes the base64 HTML part of a MIME message built by _lib/email.js.
function mimeHtml(raw) {
  const m = String(raw).match(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=]+)\r\n/);
  return m ? Buffer.from(m[1], "base64").toString("utf8") : "";
}

function baseEnv(extra) {
  return Object.assign({ GITHUB_TOKEN: "test-token", ALLOW_PREVIEW_ORIGINS: "1" }, extra || {});
}

function post(body, opts) {
  const o = opts || {};
  return new Request("http://localhost/api/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Origin": o.origin || ORIGIN, "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify(body),
  });
}

function githubCalls() { return calls.filter(function (c) { return c.url.indexOf("api.github.com") !== -1; }); }
function issuePayload() {
  const gh = githubCalls();
  assert.equal(gh.length, 1, "exactly one GitHub issue request");
  assert.equal(gh[0].init.headers.Authorization, "token test-token");
  return JSON.parse(gh[0].init.body);
}

const VALID_PROJECT = {
  artist: "Flux Collective",
  project_title: "Neural Rave",
  email: "flux@example.com",
  video_url: "https://vimeo.com/123456789",
  description: "A live audiovisual set.",
  category: "Live Visuals",
};

const VALID_PACK = {
  submission_type: "pack",
  pack_name: "Neon Geometry Vol. 1",
  artist: "Flux Collective",
  email: "jane.doe@example.com",
  preview_url: "https://vimeo.com/987654321",
  clip_count: "24",
  resolution: "1920×1080",
  frame_rate: "30",
  format: "MOV (HAP)",
  pricing: "paid",
  description: "Geometric neon loops for club sets.",
  rights_confirmed: "yes",
};

describe("/api/submit — project (unchanged behaviour)", function () {
  test("missing required project fields -> 400, no issue created", async function () {
    const res = await handle(post({ artist: "x" }), baseEnv());
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.error, "Missing required fields.");
    assert.equal(githubCalls().length, 0);
  });

  test("valid project creates an issue with the category title prefix and type label", async function () {
    const seb = fakeSEB();
    const res = await handle(post(VALID_PROJECT), baseEnv({ SEB: seb }));
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.issue_number, 4242);
    const issue = issuePayload();
    assert.equal(issue.title, "[Live Visuals] Neural Rave – Flux Collective");
    assert.deepEqual(issue.labels, ["submission", "live-visuals"]);
    assert.match(issue.body, /## Submission Details/);
    assert.match(issue.body, /layout: vjs-detail/);
  });

  test("project email: masked in the public issue, full address sent to the inbox via SEB", async function () {
    const seb = fakeSEB();
    const res = await handle(post(VALID_PROJECT), baseEnv({ SEB: seb }));
    assert.equal(res.status, 201);
    const issue = issuePayload();
    assert.equal(issue.body.indexOf("flux@example.com"), -1, "full address not in public issue");
    assert.equal(issue.title.indexOf("flux@example.com"), -1);
    assert.match(issue.body, /\*\*Email:\*\* f\*\*\*@e\*\*\*\.com \(full address sent to the submissions inbox/);
    assert.equal(issue.labels.indexOf("needs-contact"), -1);
    assert.equal(seb.sent.length, 1, "one inbox email");
    assert.equal(seb.sent[0].to, "submit@vjstv.com");
    assert.equal(seb.sent[0].from, "noreply@vjstv.com");
    assert.equal((await res.json()).contact_saved, true);
    assert.match(mimeHtml(seb.sent[0].raw), /Contact email: flux@example\.com/);
    assert.match(mimeHtml(seb.sent[0].raw), /Project: Neural Rave/);
  });

  test("project email: env.SUBMISSIONS_INBOX overrides the default inbox", async function () {
    const seb = fakeSEB();
    await handle(post(VALID_PROJECT), baseEnv({ SEB: seb, SUBMISSIONS_INBOX: "inbox@example.org" }));
    assert.equal(seb.sent[0].to, "inbox@example.org");
  });

  test("project email: send failure still files a masked issue, labelled needs-contact", async function () {
    const seb = fakeSEB(true);
    const res = await handle(post(VALID_PROJECT), baseEnv({ SEB: seb }));
    assert.equal(res.status, 201);
    const issue = issuePayload();
    assert.equal(issue.body.indexOf("flux@example.com"), -1);
    assert.match(issue.body, /f\*\*\*@e\*\*\*\.com \(full address NOT delivered/);
    assert.deepEqual(issue.labels, ["submission", "live-visuals", "needs-contact"]);
    // R19: the client must be told the address was not stored.
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.contact_saved, false);
  });

  test("project email: missing SEB binding -> needs-contact, address still masked, contact_saved:false", async function () {
    const res = await handle(post(VALID_PROJECT), baseEnv());
    assert.equal(res.status, 201);
    assert.equal((await res.json()).contact_saved, false);
    const issue = issuePayload();
    assert.equal(issue.body.indexOf("flux@example.com"), -1);
    assert.ok(issue.labels.indexOf("needs-contact") !== -1);
  });

  test("project email: nothing is sent when moderation rejects", async function () {
    const seb = fakeSEB();
    const ai = { run: async function () { return { response: '{"approved": false, "reason": "spam", "confidence": 0.9}' }; } };
    const res = await handle(post(VALID_PROJECT), baseEnv({ SEB: seb, AI: ai }));
    assert.equal(res.status, 422);
    assert.equal(seb.sent.length, 0);
    assert.equal(githubCalls().length, 0);
  });

  test("explicit submission_type=project behaves the same", async function () {
    const res = await handle(post(Object.assign({ submission_type: "project" }, VALID_PROJECT)), baseEnv());
    assert.equal(res.status, 201);
    assert.equal(issuePayload().labels[0], "submission");
  });

  test("unknown submission_type -> 400", async function () {
    const res = await handle(post(Object.assign({}, VALID_PROJECT, { submission_type: "zine" })), baseEnv());
    assert.equal(res.status, 400);
    assert.equal(githubCalls().length, 0);
  });
});

describe("/api/submit — loop pack", function () {
  test("empty pack submission lists every pack-required field", async function () {
    const res = await handle(post({ submission_type: "pack" }), baseEnv());
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "Missing required fields.");
    assert.deepEqual(body.fields, PACK_REQUIRED);
    assert.deepEqual(PACK_REQUIRED, [
      "pack_name", "artist", "email", "preview_url", "clip_count",
      "resolution", "frame_rate", "format", "pricing", "description", "rights_confirmed",
    ]);
    assert.equal(githubCalls().length, 0);
  });

  test("project fields do not satisfy the pack required set", async function () {
    const res = await handle(post(Object.assign({ submission_type: "pack" }, VALID_PROJECT)), baseEnv());
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.ok(body.fields.indexOf("pack_name") !== -1);
    assert.ok(body.fields.indexOf("preview_url") !== -1);
  });

  const invalid = [
    ["rights not confirmed", { rights_confirmed: "no" }, "rights_confirmed"],
    ["bad email", { email: "not-an-email" }, "email"],
    ["clip count not a number", { clip_count: "lots" }, "clip_count"],
    ["clip count zero", { clip_count: "0" }, "clip_count"],
    ["frame rate off-list", { frame_rate: "61" }, "frame_rate"],
    ["pricing off-list", { pricing: "maybe" }, "pricing"],
    ["preview on a non-allowlisted host", { preview_url: "https://dropbox.com/s/abc/pack.zip" }, "preview_url"],
    ["preview over http", { preview_url: "http://vimeo.com/123" }, "preview_url"],
  ];
  invalid.forEach(function (row) {
    test("invalid pack: " + row[0] + " -> 400 on " + row[2], async function () {
      const res = await handle(post(Object.assign({}, VALID_PACK, row[1])), baseEnv());
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.deepEqual(body.fields, [row[2]]);
      assert.equal(githubCalls().length, 0);
    });
  });

  test("valid pack creates a [Loop Pack] issue labelled loop-pack without publishing the email", async function () {
    const res = await handle(post(VALID_PACK), baseEnv());
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.submission_type, "pack");
    const issue = issuePayload();
    assert.equal(issue.title, "[Loop Pack] Neon Geometry Vol. 1 – Flux Collective");
    assert.ok(issue.labels.indexOf("submission") !== -1);
    assert.ok(issue.labels.indexOf("loop-pack") !== -1);
    // No email binding here: flagged, and the client is told (R19).
    assert.ok(issue.labels.indexOf("needs-contact") !== -1);
    assert.equal(body.contact_saved, false);
    assert.match(issue.body, /## Loop Pack Submission/);
    assert.match(issue.body, /\*\*Clip Count:\*\* 24/);
    assert.match(issue.body, /\*\*Frame Rate:\*\* 30/);
    assert.match(issue.body, /\*\*Format \/ Codec:\*\* MOV \(HAP\)/);
    assert.match(issue.body, /\*\*Pricing Intent:\*\* Paid \(pricing to discuss\)/);
    assert.match(issue.body, /\*\*Preview Reel:\*\* https:\/\/vimeo\.com\/987654321/);
    assert.match(issue.body, /layout: loop-pack/);
    assert.match(issue.body, /verify specs against delivered files/i);
    // The repo is public: the full address must never be in the issue.
    assert.equal(issue.body.indexOf("jane.doe@example.com"), -1);
    assert.equal(issue.title.indexOf("jane.doe@example.com"), -1);
    assert.match(issue.body, /j\*\*\*@e\*\*\*\.com/);
  });

  test("pack email delivered via SEB -> no needs-contact, full address only in the inbox email", async function () {
    const seb = fakeSEB();
    const res = await handle(post(VALID_PACK), baseEnv({ SEB: seb }));
    assert.equal(res.status, 201);
    const issue = issuePayload();
    assert.deepEqual(issue.labels, ["submission", "loop-pack"]);
    assert.equal((await res.json()).contact_saved, true);
    assert.equal(issue.body.indexOf("jane.doe@example.com"), -1);
    assert.equal(seb.sent.length, 1);
    assert.equal(seb.sent[0].to, "submit@vjstv.com");
    assert.match(mimeHtml(seb.sent[0].raw), /Contact email: jane\.doe@example\.com/);
    assert.match(mimeHtml(seb.sent[0].raw), /Pack: Neon Geometry Vol\. 1/);
  });

  test("FormData-style checkbox value 'on' is accepted", async function () {
    const res = await handle(post(Object.assign({}, VALID_PACK, { rights_confirmed: "on", pricing: "free", frame_rate: "mixed" })), baseEnv());
    assert.equal(res.status, 201);
    assert.match(issuePayload().body, /\*\*Pricing Intent:\*\* Free/);
  });

  test("pack goes through the same origin guard", async function () {
    const res = await handle(post(VALID_PACK, { origin: "https://evil.example" }), baseEnv());
    assert.equal(res.status, 403);
    assert.equal(githubCalls().length, 0);
  });

  test("pack goes through the same turnstile check (missing token -> 403)", async function () {
    const res = await handle(post(VALID_PACK), baseEnv({ TURNSTILE_SECRET_KEY: "secret" }));
    assert.equal(res.status, 403);
    assert.equal(githubCalls().length, 0);
  });

  test("pack goes through the same turnstile check (invalid token -> 403)", async function () {
    const res = await handle(post(Object.assign({ "cf-turnstile-response": "bad" }, VALID_PACK)), baseEnv({ TURNSTILE_SECRET_KEY: "secret" }));
    assert.equal(res.status, 403);
    assert.equal(githubCalls().length, 0);
  });

  test("pack goes through the same rate limit (429 with Retry-After)", async function () {
    const kv = { get: async function () { return "5"; }, put: async function () {} };
    const res = await handle(post(VALID_PACK), baseEnv({ RATE_LIMIT_KV: kv }));
    assert.equal(res.status, 429);
    assert.ok(res.headers.get("Retry-After"));
    assert.equal(githubCalls().length, 0);
  });

  test("pack goes through the same moderation (rejection -> 422)", async function () {
    const ai = { run: async function () { return { response: '{"approved": false, "reason": "spam", "confidence": 0.9}' }; } };
    const res = await handle(post(VALID_PACK), baseEnv({ AI: ai }));
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.moderated, true);
    assert.equal(githubCalls().length, 0);
  });

  test("moderator failure still files the pack, tagged needs-review", async function () {
    const ai = { run: async function () { return { response: "not json" }; } };
    const res = await handle(post(VALID_PACK), baseEnv({ AI: ai }));
    assert.equal(res.status, 201);
    assert.ok(issuePayload().labels.indexOf("needs-review") !== -1);
  });

  test("honeypot is trapped for packs too", async function () {
    const res = await handle(post(Object.assign({ honeypot: "bot" }, VALID_PACK)), baseEnv());
    assert.equal(res.status, 200);
    assert.equal(githubCalls().length, 0);
  });
});

describe("validation helpers (additive)", function () {
  test("missingFields / isAffirmative / parseClipCount / maskEmail", function () {
    assert.deepEqual(missingFields({ a: "x", b: "  " }, ["a", "b", "c"]), ["b", "c"]);
    assert.equal(isAffirmative("on"), true);
    assert.equal(isAffirmative(""), false);
    assert.equal(parseClipCount("18"), 18);
    assert.equal(parseClipCount("1.5"), null);
    assert.equal(parseClipCount("10001"), null);
    assert.equal(maskEmail("jane.doe@example.com"), "j***@e***.com");
  });
});

// ---------- source assertions ----------
function attrs(tag) {
  const out = {};
  const re = /([a-zA-Z_:-]+)(?:\s*=\s*"([^"]*)")?/g;
  let m;
  const inner = tag.replace(/^<\w+/, "").replace(/\/?>$/, "");
  while ((m = re.exec(inner))) out[m[1].toLowerCase()] = m[2] === undefined ? "" : m[2];
  return out;
}

describe("/submit page", function () {
  const html = read("submit/index.html");
  const flows = html.slice(html.indexOf('<section id="flow-project"'), html.indexOf("<!-- ================= LOOP PACK FLOW") ) +
    html.slice(html.indexOf('<section id="flow-pack"'), html.indexOf("{% include vjstv-footer.html %}"));
  const projectForm = html.slice(html.indexOf('<form id="project-form"'), html.indexOf("</form>", html.indexOf('<form id="project-form"')));
  const packForm = html.slice(html.indexOf('<form id="pack-form"'), html.indexOf("</form>", html.indexOf('<form id="pack-form"')));

  test("both terms links point at /terms#submissions and no href=\"#\" remains", function () {
    ["project-terms-link", "pack-terms-link"].forEach(function (id) {
      const m = html.match(new RegExp('<a [^>]*id="' + id + '"[^>]*>'));
      assert.ok(m, id + " present");
      assert.equal(attrs(m[0]).href, "/terms#submissions");
    });
    assert.equal(/href="#"/.test(html), false);
  });

  test("terms page has the #submissions anchor", function () {
    assert.match(read("terms/index.html"), /<section id="submissions"/);
    assert.match(read("terms/index.html"), /^permalink: \/terms$/m);
  });

  test("default view is a chooser linking to two deep-linkable flows", function () {
    assert.match(html, /<section id="sf-chooser" aria-labelledby="sf-chooser-title">/);
    assert.match(html, /<h2 id="sf-chooser-title">What would you like to submit\?<\/h2>/);
    assert.match(html, /id="choose-project" href="\/submit\/\?type=project"/);
    assert.match(html, /id="choose-pack" href="\/submit\/\?type=pack"/);
    assert.match(html, /<section id="flow-project"[^>]*hidden>/);
    assert.match(html, /<section id="flow-pack"[^>]*hidden>/);
    assert.match(html, /if \(type !== 'project' && type !== 'pack'\) type = 'chooser';/);
  });

  test("each flow has its own heading, instructions, form, error summary and success state", function () {
    [["project", "Submit a Project", "Project received"], ["pack", "Submit a Loop Pack", "Loop pack received"]].forEach(function (r) {
      const t = r[0];
      assert.match(html, new RegExp('<h2 id="' + t + '-heading">' + r[1] + "</h2>"));
      assert.match(html, new RegExp('<form id="' + t + '-form"[^>]*aria-labelledby="' + t + '-heading"'));
      assert.match(html, new RegExp('<input type="hidden" name="submission_type" value="' + t + '">'));
      assert.match(html, new RegExp('id="' + t + '-error-summary" class="vjs-sf-summary" tabindex="-1"'));
      assert.match(html, new RegExp('<div id="' + t + '-success" class="vjs-sf-success" tabindex="-1"[^>]*hidden>'));
      assert.match(html, new RegExp('<h3 id="' + t + '-success-title">' + r[2] + "</h3>"));
    });
    assert.match(packForm, /Do not upload the pack here/);
    assert.doesNotMatch(projectForm, /name="pack_name"/);
    assert.doesNotMatch(packForm, /name="project_title"/);
  });

  test("every visible control has a <label for> (or is wrapped by one)", function () {
    const controls = flows.match(/<(input|select|textarea)\b[^>]*>/g) || [];
    assert.ok(controls.length >= 25, "found " + controls.length + " controls");
    controls.forEach(function (tag) {
      const a = attrs(tag);
      if (a.type === "hidden") return;
      assert.ok(a.id, "control has an id: " + tag);
      assert.ok(flows.indexOf('for="' + a.id + '"') !== -1, "label for=" + a.id);
    });
  });

  test("required controls say (required) visibly, have an error slot, describedby targets exist", function () {
    const controls = flows.match(/<(input|select|textarea)\b[^>]*>/g) || [];
    let required = 0;
    controls.forEach(function (tag) {
      const a = attrs(tag);
      if (a.type === "hidden") return;
      if ("required" in a && a.type !== "radio") {
        required++;
        const labelRe = new RegExp('<label[^>]*for="' + a.id + '"[^>]*>([\\s\\S]*?)</label>');
        const lm = flows.match(labelRe);
        assert.ok(lm && /\(required\)/.test(lm[1]), "visible (required) for " + a.id);
        assert.ok(flows.indexOf('id="' + a.id + '-error"') !== -1, "inline error slot for " + a.id);
      }
      (a["aria-describedby"] || "").split(/\s+/).filter(Boolean).forEach(function (id) {
        assert.ok(html.indexOf('id="' + id + '"') !== -1, "describedby target " + id);
      });
    });
    assert.equal(required, 6 + 10, "6 project + 10 pack required controls (+ pricing radio group)");
    assert.match(packForm, /<legend class="vjs-sf-legend">Pricing Intent <span class="vjs-sf-req">\(required\)<\/span><\/legend>/);
  });

  test("R20: artist/collective fields do not autofill the personal name", function () {
    ["f-artist", "p-artist"].forEach(function (id) {
      const m = html.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'));
      assert.ok(m, id);
      assert.equal(attrs(m[0]).autocomplete, "off", id);
    });
    assert.doesNotMatch(html, /name="artist"[^>]*autocomplete="name"/);
  });

  test("pack form posts every server-required pack field", function () {
    PACK_REQUIRED.forEach(function (name) {
      assert.ok(packForm.indexOf('name="' + name + '"') !== -1, "pack field " + name);
    });
  });

  test("error summary is focused and links to fields; aria-invalid is set", function () {
    assert.match(html, /summary\.focus\(\)/);
    assert.match(html, /a\.href = '#' \+ target\.id/);
    assert.match(html, /setAttribute\('aria-invalid', 'true'\)/);
    assert.match(html, /success\.focus\(\)/);
    assert.doesNotMatch(html, /#404040/);
  });

  test("success keeps the conversion funnel: redirect to /thank-you/submit/ (type=pack + ref)", function () {
    assert.match(html, /if \(t === 'pack'\) qs\.push\('type=pack'\);/);
    assert.match(html, /qs\.push\('ref=' \+ encodeURIComponent\(result\.issue_number\)\)/);
    assert.match(html, /var next = '\/thank-you\/submit\/' \+ \(qs\.length \? '\?' \+ qs\.join\('&'\) : ''\);/);
    assert.match(html, /window\.location\.assign\(next\);\s*return;\s*\} catch \(navErr\) \{\s*showSuccessFallback\(result\);/);
  });

  test("submit_complete fires once: on the thank-you page, or in the in-page fallback only", function () {
    const calls = html.match(/vjsTrack\('submit_complete'/g) || [];
    assert.equal(calls.length, 1, "one call site on /submit");
    const fallback = html.slice(html.indexOf("function showSuccessFallback("), html.indexOf("function resetButton("));
    assert.match(fallback, /vjsTrack\('submit_complete'/, "only inside the no-redirect fallback");
    const ty = read("thank-you/submit/index.html");
    assert.equal((ty.match(/vjsTrack\('submit_complete'/g) || []).length, 1, "one call on thank-you");
  });
});

describe("/thank-you/submit", function () {
  const ty = read("thank-you/submit/index.html");
  test("shows loop-pack copy for ?type=pack and keeps project copy by default", function () {
    assert.match(ty, /^permalink: \/thank-you\/submit\/$/m);
    assert.match(ty, /id="ty-title">Your project is in the queue\.<\/h1>/);
    assert.match(ty, /get\('type'\) === 'pack'/);
    assert.match(ty, /'Your loop pack is in the queue\.'/);
  });

  test("R22: submit_complete carries the form type from ?type", function () {
    assert.match(ty, /window\.vjsTrack\('submit_complete', \{\s*source: 'submit-page',\s*type: new URLSearchParams\(location\.search\)\.get\('type'\) === 'pack' \? 'pack' : 'project'\s*\}\);/);
  });

  test("R19: contact=0 replaces 'we'll reply by email' with an honest instruction", function () {
    assert.match(ty, /params\.get\('contact'\) !== '0'/);
    assert.match(ty, /but couldn\\u2019t store your contact address\. Please email /);
    assert.match(ty, /a\.textContent = 'submit@vjstv\.com';/);
    // WCAG 1.4.1: the link is not distinguished by colour alone.
    assert.match(ty, /a\.style\.textDecoration = 'underline';/);
    assert.match(ty, /' and quote ' \+ n \+ ' so we can reply\.'/);
    const submit = read("submit/index.html");
    assert.match(submit, /if \(result\.contact_saved === false\) qs\.push\('contact=0'\);/);
    assert.match(submit, /if \(result\.contact_saved === false\) \{[\s\S]*?couldn\\u2019t store your contact address[\s\S]*?submit@vjstv\.com/);
  });
});

describe("marketplace", function () {
  const html = read("marketplace/index.html");
  test("both Submit Your Pack CTAs go to the pack intake", function () {
    const ctas = html.match(/<a href="([^"]*)" class="vjs-mp-(?:submit-pack-btn|btn-primary)">/g) || [];
    assert.equal(ctas.length, 2);
    ctas.forEach(function (c) { assert.match(c, /href="\/submit\/\?type=pack"/); });
    assert.equal(/href="\/submit"/.test(html), false);
  });
  test("filter recovery (Paid -> zero -> Show All) is intact", function () {
    assert.match(html, /data-filter="paid"/);
    assert.match(html, /<button type="button" class="vjs-mp-filter-btn" id="mpShowAll">SHOW ALL<\/button>/);
    assert.match(html, /emptyState\.style\.display = visible === 0 \? 'block' : 'none'/);
    assert.match(html, /showAll\.addEventListener\('click', function\(\) \{\s*mpSetFilter\('all'\);[\s\S]*?allBtn\.focus\(\)/);
  });
  test("M1: filter buttons expose state with aria-pressed in a labelled group", function () {
    assert.match(html, /<div class="vjs-mp-filter-inner" role="group" aria-label="Filter packs">/);
    const btns = html.match(/<button type="button" class="vjs-mp-filter-btn[^"]*" data-filter="[^"]+" aria-pressed="(true|false)">/g) || [];
    assert.equal(btns.length, 9);
    assert.equal(btns.filter(function (b) { return /aria-pressed="true"/.test(b); }).length, 1);
    assert.match(html, /b\.setAttribute\('aria-pressed', on \? 'true' : 'false'\);/);
  });
  test("M2: result count and empty state are announced politely", function () {
    assert.match(html, /<p id="mpFilterStatus" class="vjs-visually-hidden" role="status" aria-live="polite" aria-atomic="true"><\/p>/);
    assert.match(html, /'No packs match this filter\. Use the Show All button below the grid to see every pack\.'/);
    assert.match(read("marketplace/index.html"), /<link rel="stylesheet" href="\/assets\/css\/forms\.css">/, "visually-hidden class available");
  });
});

describe("pack specs: single source of truth", function () {
  const SPEC_LITERALS = /30fps|60fps|ProRes|H\.264|\bMOV\b|\bMP4\b|1920×1080/;

  test("free-loops FAQ and JSON-LD specs come from Liquid, not literals", function () {
    const src = read("free-loops/index.html");
    const ld = src.slice(src.indexOf('<script type="application/ld+json">'), src.indexOf("</script>"));
    const faq = src.slice(src.indexOf('id="faq"'), src.indexOf("SECOND CTA"));
    assert.doesNotMatch(ld, SPEC_LITERALS);
    assert.doesNotMatch(faq, SPEC_LITERALS);
    assert.match(src, /^pack_slug: vjstv-loops-01$/m);
    assert.match(src, /\{\{ fl\.formats \| join: " \/ " \}\}/);
    assert.match(src, /\{\{ fl\.fps \}\}fps/);
    assert.match(src, /\{\{ fl\.resolution \}\}/);
    assert.match(ld, /fl_specs/);
    assert.match(ld, /\| jsonify/);
  });

  test("pack layout renders specs from front matter", function () {
    const src = read("_layouts/loop-pack.html");
    assert.match(src, /\{\{ page\.clip_count \}\} clips\|\{\{ page\.resolution \}\} at \{\{ page\.fps \}\}fps\|\{\{ page\.formats \| join: " \/ " \}\} files/);
  });

  test("pack front matter keeps specs only in the spec fields", function () {
    const md = read("_loop_packs/vjstv-loops-01.md");
    const fm = md.split("---")[1];
    assert.match(fm, /^fps: \d+/m);
    assert.match(fm, /^formats: \[/m);
    assert.match(fm, /^clip_count: \d+/m);
    const wyg = fm.slice(fm.indexOf("what_you_get:"));
    assert.doesNotMatch(wyg, /fps|\b\d{3,4}×\d{3,4}\b|\bMP4\b|\bMOV\b|\b\d+ (?:seamlessly looping )?clips\b/);
  });

  test("built free-loops JSON-LD matches the pack front matter (skips without _site)", function (t) {
    const built = path.join(ROOT, "_site/free-loops/index.html");
    if (!existsSync(built)) { t.skip("_site not built"); return; }
    const md = read("_loop_packs/vjstv-loops-01.md");
    const fps = md.match(/^fps: (\d+)/m)[1];
    const formats = JSON.parse(md.match(/^formats: (\[.*\])$/m)[1]);
    const res = md.match(/^resolution: "([^"]+)"/m)[1];
    const html = readFileSync(built, "utf8");
    const blocks = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) || [];
    const faq = blocks.map(function (b) { return JSON.parse(b.replace(/<\/?script[^>]*>/g, "")); })
      .find(function (d) { return d["@type"] === "FAQPage"; });
    assert.ok(faq, "FAQPage JSON-LD present");
    const fmt = faq.mainEntity.find(function (q) { return /file formats/i.test(q.name); }).acceptedAnswer.text;
    assert.ok(fmt.indexOf(formats.join(" / ") + " files") !== -1, fmt);
    assert.ok(fmt.indexOf(res) !== -1, fmt);
    assert.ok(fmt.indexOf(fps + "fps") !== -1, fmt);
    // The old hard-coded claim must not reappear in the rendered FAQ.
    const faqHtml = html.slice(html.indexOf('id="faq"'));
    assert.equal(/ProRes/.test(faqHtml) && formats.indexOf("ProRes") === -1, false);
    if (fps !== "30") assert.doesNotMatch(faqHtml, /\b30fps/);
  });
});

describe("pack page previews and reel", function () {
  const src = read("_layouts/loop-pack.html");
  test("no '+N more' button and no scroll to unrelated content", function () {
    assert.doesNotMatch(src, /\| minus: 4 \}\} more/);
    assert.doesNotMatch(src, /scrollIntoView/);
    // R23: describe only what is verifiable about the reel.
    assert.match(src, /\{\{ preview_count \}\} of \{\{ page\.clip_count \}\} clips have still previews\.\{% if page\.preview_video_url %\} The preview reel shows a montage from the pack\.\{% endif %\}/);
    assert.doesNotMatch(src, /the rest are in the preview reel/);
  });
  test("R21: free packs do not promise an instant download (double opt-in)", function () {
    assert.match(src, /\{% if page\.price == 0 %\}Download link emailed after you confirm your address\{% else %\}Instant download\{% endif %\} · Commercial use · No DRM/);
    const md = read("_loop_packs/vjstv-loops-01.md");
    assert.doesNotMatch(md, /Instant download/);
    assert.match(md, /"Download link emailed after you confirm your address"/);
  });
  test("still previews are buttons with aria-pressed that swap the main preview", function () {
    assert.match(src, /<button type="button" class="vjs-pk-preview-btn" aria-pressed="false"/);
    assert.match(src, /setAttribute\('aria-pressed', 'true'\)/);
    assert.match(src, /still\.src = btn\.getAttribute\('data-src'\)/);
  });
  test("preview reel has a text alternative and no autoplay under reduced motion", function () {
    const video = src.match(/<video\b[^>]*>/)[0];
    assert.doesNotMatch(video, /\bautoplay\b/);
    assert.match(video, /aria-describedby="pk-reel-desc"/);
    assert.match(src, /id="pk-reel-desc"/);
    assert.match(src, /prefers-reduced-motion: reduce/);
    assert.match(src, /if \(!reduce\) \{ var p = reel\.play\(\)/);
    assert.match(src, /id="pk-reel-toggle"/);
  });
});

describe("free-loops email gate", function () {
  const src = read("free-loops/index.html");
  test("labelled email fields, privacy line, status + alert regions", function () {
    ["free-loops-email", "free-loops-email-2"].forEach(function (id) {
      assert.match(src, new RegExp('<label class="vjs-sf-label" for="' + id + '">'));
    });
    assert.match(src, /id="free-loops-msg" class="vjs-sf-msg is-success" role="status"/);
    assert.match(src, /id="free-loops-error" class="vjs-sf-msg is-error" role="alert"/);
    assert.match(src, /id="free-loops-error-2" class="vjs-sf-msg is-error" role="alert"/);
    assert.match(src, /href="\/privacy">privacy policy<\/a>/);
    assert.match(src, /res\.status === 429/);
    // No unsupported reach claim: network figures are labelled build-time counts.
    assert.doesNotMatch(src, /50\+ countries|Used by \{\{/);
    assert.match(src, /artists in <span data-stat="countries">\{\{ fl_countries \}\}<\/span> countries/);
    // FAQ / gate text uses the readable token, never the #7070a0 muted token.
    assert.doesNotMatch(src, /var\(--vjs-text-muted\)|#7070a0/);
  });
});

describe("focus visibility", function () {
  test("owned pages keep a 2px #00f9ff focus ring (offset 3px) and no outline:none", function () {
    const css = read("assets/css/forms.css");
    assert.match(css, /\.vjs-sf button:focus-visible,[\s\S]*?\.vjs-mp-page \.vjs-mp-filter-btn:focus-visible,[\s\S]*?\{\s*outline: 2px solid #00f9ff !important;\s*outline-offset: 3px !important;/);
    ["submit/index.html", "free-loops/index.html", "marketplace/index.html", "_layouts/loop-pack.html", "assets/css/forms.css"].forEach(function (f) {
      assert.doesNotMatch(read(f), /outline\s*:\s*(none|0)\b/, f);
    });
    ["submit/index.html", "free-loops/index.html", "marketplace/index.html", "_layouts/loop-pack.html"].forEach(function (f) {
      assert.match(read(f), /<link rel="stylesheet" href="\/assets\/css\/forms\.css">/, f);
    });
  });
});

describe("free-loops network figures (build-time)", function () {
  test("rendered country count equals distinct artist countries (skips without _site)", function (t) {
    const built = path.join(ROOT, "_site/free-loops/index.html");
    if (!existsSync(built)) { t.skip("_site not built"); return; }
    const dir = path.join(ROOT, "_vjs");
    const countries = new Set();
    readdirSync(dir).filter(function (f) { return /\.md$/.test(f); }).forEach(function (f) {
      const m = readFileSync(path.join(dir, f), "utf8").match(/^country:\s*"?([^"\n]*)"?\s*$/m);
      if (m && m[1].trim() && m[1].trim() !== "International") countries.add(m[1].trim());
    });
    const html = readFileSync(built, "utf8");
    const got = html.match(/<span data-stat="countries">(\d+)<\/span>/);
    assert.ok(got, "countries stat rendered");
    assert.equal(Number(got[1]), countries.size);
    assert.doesNotMatch(html, /50\+ countries/);
  });
});

describe("forms.css contrast", function () {
  function lum(hex) {
    const h = hex.replace("#", "");
    const c = [0, 2, 4].map(function (i) {
      const v = parseInt(h.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function ratio(a, b) {
    const x = lum(a), y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  test("label/hint/error/placeholder text >= 4.5:1, input border >= 3:1 on #050505", function () {
    const css = read("assets/css/forms.css");
    const v = function (name) { return css.match(new RegExp("--sf-" + name + ":\\s*(#[0-9a-fA-F]{6})"))[1]; };
    ["label", "hint", "error", "placeholder"].forEach(function (n) {
      assert.ok(ratio(v(n), "#0a0a12") >= 4.5, n + " " + ratio(v(n), "#0a0a12").toFixed(2));
    });
    assert.ok(ratio(v("input-border"), "#050505") >= 3, "input border");
    assert.equal(v("input-border").toLowerCase(), "#6b6b8a", "design-system input border token");
    assert.ok(ratio(v("error-border"), "#050505") >= 3, "error border");
    assert.doesNotMatch(css, /#7070a0|#33334d|#55557a/i);
  });
});
