function stripHeaderInjection(value) {
  return String(value || "").replace(/[\r\n\u0000]+/g, " ").trim();
}

const FROM = { email: "noreply@vjstv.com", name: "VJs TV" };

// content: { html } and/or { text }. Returns true once Cloudflare accepts the
// message, null when it could not be sent. The runtime builds the MIME message.
export async function sendMessage(env, to, subject, content) {
  if (!env || !env.SEB) return null;
  const safeTo = stripHeaderInjection(to);
  if (!safeTo || safeTo.indexOf("@") === -1) return null;

  try {
    await env.SEB.send({
      ...content,
      from: FROM,
      to: safeTo,
      subject: stripHeaderInjection(subject).slice(0, 200),
    });
    return true;
  } catch (err) {
    console.error("[email] send failed:", (err && (err.code || err.message)) || err);
    return null;
  }
}

export function sendEmail(env, to, subject, html) {
  return sendMessage(env, to, subject, { html });
}

export function emailTemplate(heading, body) {
  const safeHeading = String(heading || "").replace(/[<>]/g, "");
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#050505;font-family:'Helvetica Neue',Arial,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:40px 24px;">
    <div style="text-align:center;margin-bottom:32px;">
      <span style="font-size:28px;font-weight:800;letter-spacing:2px;">
        <span style="color:#ff0044;">VJs</span>
        <span style="color:#ffffff;"> TV</span>
      </span>
    </div>
    <div style="background:#0a0a0a;border:1px solid #1a1a1a;padding:32px 24px;">
      <h1 style="color:#ffffff;font-size:20px;margin:0 0 16px 0;font-weight:700;">${safeHeading}</h1>
      <div style="color:#999999;font-size:14px;line-height:1.6;">
        ${body}
      </div>
    </div>
    <div style="text-align:center;margin-top:24px;color:#555555;font-size:11px;">
      <a href="https://vjstv.com" style="color:#ff0044;text-decoration:none;">vjstv.com</a>
      &nbsp;&mdash;&nbsp; Global Broadcast Network for VJ Culture
    </div>
  </div>
</body>
</html>`;
}
