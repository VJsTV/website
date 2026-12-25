// Stand-in for the Cloudflare send_email binding: records messages, or throws
// to simulate a failed send. Nothing leaves the process. Like the real send(),
// it rejects messages that are not in the structured form, so a test cannot
// pass with mail that production would refuse.
const FIELDS = new Set(["from", "to", "subject", "html", "text"]);

export function fakeSEB(fail) {
  const sent = [];
  return {
    sent,
    async send(msg) {
      if (fail) throw new Error("send failed");
      const unknown = Object.keys(msg).filter((k) => !FIELDS.has(k));
      if (unknown.length) throw new TypeError("unknown field: " + unknown);
      if (!msg.from?.email || !msg.from?.name) throw new TypeError("from needs email and name");
      for (const k of ["to", "subject"]) {
        if (typeof msg[k] !== "string" || !msg[k]) throw new TypeError("missing " + k);
      }
      if (!msg.html && !msg.text) throw new TypeError("missing html or text");
      sent.push(msg);
    },
  };
}
