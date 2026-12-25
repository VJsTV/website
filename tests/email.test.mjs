// Outgoing mail: every message goes through functions/_lib/email.js and the
// SEB send_email binding.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { sendEmail } from "../functions/_lib/email.js";
import { handlePost as handleWebhook } from "../functions/api/checkout/webhook.js";
import { fakeSEB } from "./helpers/fake-seb.mjs";

test("sendEmail sends a structured message from the VJs TV address", async () => {
  const seb = fakeSEB();
  assert.equal(await sendEmail({ SEB: seb }, "ana@example.com", "You’re in — welcome", "<p>Olá</p>"), true);
  assert.deepEqual(seb.sent, [{
    from: { email: "noreply@vjstv.com", name: "VJs TV" },
    to: "ana@example.com",
    subject: "You’re in — welcome",
    html: "<p>Olá</p>",
  }]);
});

test("sendEmail keeps line breaks out of the recipient and subject", async () => {
  const seb = fakeSEB();
  await sendEmail({ SEB: seb }, "ana@example.com\r\n", "Hi\r\nBcc: x@example.com", "<p>x</p>");
  assert.equal(seb.sent[0].to, "ana@example.com");
  assert.equal(seb.sent[0].subject, "Hi Bcc: x@example.com");
});

test("sendEmail reports and logs a failed send", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  assert.equal(await sendEmail({ SEB: fakeSEB(true) }, "ana@example.com", "s", "<p>x</p>"), null);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(await sendEmail({}, "ana@example.com", "s", "<p>x</p>"), null);
  assert.equal(await sendEmail({ SEB: fakeSEB() }, "not-an-address", "s", "<p>x</p>"), null);
});

const SECRET = "whsec_test";
function webhook(env, { sign = SECRET } = {}) {
  const body = JSON.stringify({
    type: "checkout.session.completed",
    data: { object: { metadata: { slug: "neon-pack" }, customer_details: { email: "buyer@example.com" } } },
  });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", sign).update(`${t}.${body}`).digest("hex");
  return handleWebhook(
    new Request("http://localhost/api/checkout/webhook", {
      method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${v1}` },
    }),
    { STRIPE_WEBHOOK_SECRET: SECRET, ...env }
  );
}

test("a paid checkout emails the buyer the download link", async () => {
  const seb = fakeSEB();
  assert.equal((await webhook({ SEB: seb })).status, 200);
  assert.equal(seb.sent.length, 1);
  assert.equal(seb.sent[0].to, "buyer@example.com");
  assert.equal(seb.sent[0].subject, "Your VJs TV download is ready");
  assert.match(seb.sent[0].text, /^https:\/\/assets\.vjstv\.com\/downloads\/neon-pack\.zip$/m);
});

test("an unsigned checkout event sends nothing", async () => {
  const seb = fakeSEB();
  assert.equal((await webhook({ SEB: seb }, { sign: "wrong" })).status, 400);
  assert.equal(seb.sent.length, 0);
});
