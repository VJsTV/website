import { json } from "../_lib/json.js";
import { guardPost } from "../_lib/guard.js";
import { createIssue } from "../_lib/github.js";
import { moderateContent } from "../_lib/moderation.js";
import {
  slugify,
  extractVimeoId,
  validateVideoUrl,
  mapTypeToLabel,
  isValidEmail,
  missingFields,
  isAffirmative,
  parseClipCount,
  PACK_FRAME_RATES,
  PACK_PRICING,
  maskEmail,
} from "../_lib/validation.js";
import { sendEmail, emailTemplate } from "../_lib/email.js";

// The VJsTV/website repo is public, so submission issues never contain the
// submitter's full email address. It is sent to this inbox instead.
const DEFAULT_SUBMISSIONS_INBOX = "submit@vjstv.com";

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// Sends the submitter's full address to the private submissions inbox via
// the SEB send_email binding and returns the line for the public issue,
// which only ever carries the masked address.
async function deliverContact(env, email, subject, heading, details) {
  const inbox = (env && env.SUBMISSIONS_INBOX) || DEFAULT_SUBMISSIONS_INBOX;
  const html = details.map(function (d) {
    return "<p>" + escapeHtml(d[0]) + ": " + escapeHtml(d[1]) + "</p>";
  }).join("") + "<p>Contact email: " + escapeHtml(email) + "</p>";
  const sent = await sendEmail(env, inbox, subject, emailTemplate(heading, html));
  return {
    sent: !!sent,
    line: "**Email:** " + maskEmail(email) + (sent
      ? " (full address sent to the submissions inbox, not published here)"
      : " (full address NOT delivered: email send failed)"),
  };
}

const REQUIRED = ["artist", "project_title", "email", "video_url", "description", "category"];

// Loop-pack intake (submission_type: "pack"). The pack itself is never
// uploaded here: submitters send a preview reel link and we arrange
// delivery of the files by email after review.
export const PACK_REQUIRED = [
  "pack_name", "artist", "email", "preview_url", "clip_count",
  "resolution", "frame_rate", "format", "pricing", "description", "rights_confirmed",
];

export async function handle(request, env) {

  const guard = await guardPost(request, env, { endpoint: "submit" });
  if (guard.response) return guard.response;
  const data = guard.data;

  const submissionType = String(data.submission_type || "project").trim().toLowerCase();
  if (submissionType === "pack") return handlePack(request, env, data);
  if (submissionType !== "project") {
    return json({ success: false, error: "Unknown submission type." }, 400, request, env);
  }

  for (let i = 0; i < REQUIRED.length; i++) {
    if (!data[REQUIRED[i]] || String(data[REQUIRED[i]]).trim() === "") {
      return json({ success: false, error: "Missing required fields." }, 400, request, env);
    }
  }

  const artist = String(data.artist).trim().slice(0, 200);
  const projectTitle = String(data.project_title).trim().slice(0, 200);
  const email = String(data.email).trim().slice(0, 254);
  const description = String(data.description).trim().slice(0, 5000);
  const category = String(data.category).trim().slice(0, 60);
  const location = String(data.location || "").trim().slice(0, 200);
  const studio = String(data.studio || "").trim().slice(0, 200);
  const website = String(data.website || "").trim().slice(0, 500);
  const instagram = String(data.instagram || "").trim().slice(0, 200);
  const vimeoProfile = String(data.vimeo || "").trim().slice(0, 200);
  const technologyRaw = String(data.technology || "").trim().slice(0, 500);
  const yearRaw = String(data.year || "").trim();
  const year = /^\d{4}$/.test(yearRaw) ? yearRaw : String(new Date().getFullYear());

  if (!isValidEmail(email)) {
    return json({ success: false, error: "Please provide a valid email address." }, 400, request, env);
  }

  const videoCheck = validateVideoUrl(data.video_url);
  if (!videoCheck.ok) {
    return json({ success: false, error: videoCheck.error }, 400, request, env);
  }
  const videoUrl = videoCheck.url;

  const moderation = await moderateContent(
    env,
    [projectTitle, artist, description, technologyRaw, location].join("\n"),
    "project"
  );
  // Genuine moderator rejection blocks the submission. A "needsReview"
  // signal means the moderator failed (parse error / network) — we still
  // create the issue but tag it for manual review rather than 422-ing the
  // user, since that is fail-safe behaviour, not approval.
  if (moderation.available && !moderation.approved && !moderation.needsReview) {
    return json({
      success: false,
      moderated: true,
      error: "Submission flagged by moderation: " + (moderation.reason || "Content policy violation."),
    }, 422, request, env);
  }

  // VJsTV/website is public: the issue gets a masked address only; the full
  // address goes to the private submissions inbox.
  const contact = await deliverContact(env, email, "Project submission: " + projectTitle,
    "New project submission",
    [["Project", projectTitle], ["Artist", artist], ["Video", videoUrl]]);

  const vimeoId = extractVimeoId(videoUrl);
  const nameSlug = slugify(projectTitle + "-" + artist);
  const typeLabel = mapTypeToLabel(category);
  const issueTitle = "[" + category + "] " + projectTitle + " \u2013 " + artist;

  const technologies = technologyRaw
    ? technologyRaw.split(",").map(function (t) { return t.trim(); }).filter(Boolean)
    : [];

  const frontMatter = [
    "---",
    'layout: vjs-detail',
    vimeoId ? 'vimeo_id: "' + vimeoId + '"' : null,
    'title: "' + projectTitle.replace(/"/g, '\\"') + '"',
    'name: "' + nameSlug + '"',
    'artist: "' + artist.replace(/"/g, '\\"') + '"',
    'project_type: "' + category + '"',
    'location: "' + location.replace(/"/g, '\\"') + '"',
    'year: ' + year,
    'video_url: "' + (vimeoId ? 'https://player.vimeo.com/video/' + vimeoId : videoUrl) + '"',
    'description: "' + description.replace(/"/g, '\\"').replace(/\n/g, " ") + '"',
    'featured: false',
    website ? 'website: "' + website.replace(/"/g, '\\"') + '"' : null,
    studio ? 'studio: "' + studio.replace(/"/g, '\\"') + '"' : null,
  ].filter(Boolean);

  if (technologies.length > 0) {
    frontMatter.push("technologies:");
    technologies.forEach(function (t) { frontMatter.push('  - "' + t.replace(/"/g, '\\"') + '"'); });
  }

  const social = {};
  if (instagram) social.instagram = instagram;
  if (vimeoProfile) social.vimeo = vimeoProfile;
  if (Object.keys(social).length > 0) {
    frontMatter.push("social:");
    Object.keys(social).forEach(function (k) {
      frontMatter.push('  ' + k + ': "' + social[k].replace(/"/g, '\\"') + '"');
    });
  }

  frontMatter.push("---");
  frontMatter.push("");
  frontMatter.push("**" + projectTitle + "** by **" + artist + "** \u2014 " + description.replace(/\n/g, " "));

  const moderationNote = moderation.needsReview
    ? "\n\n> **AI Moderation:** Needs manual review (moderator unavailable or returned non-JSON)."
    : (moderation.confidence
      ? "\n\n> **AI Moderation:** Approved (confidence: " + (moderation.confidence * 100).toFixed(0) + "%)"
      : "");

  const issueBody = [
    "## Submission Details", "",
    "**Artist / Collective:** " + artist,
    "**Project Title:** " + projectTitle,
    "**Category:** " + category,
    contact.line,
    "**Location:** " + (location || "N/A"),
    "**Year:** " + year,
    "**Video Link:** " + videoUrl,
    vimeoId ? "**Vimeo ID:** " + vimeoId : null,
    "", "### Description", "", description, "",
    "**Technologies:** " + (technologyRaw || "N/A"),
    "**Studio:** " + (studio || "N/A"),
    "**Website:** " + (website || "N/A"),
    "**Instagram:** " + (instagram || "N/A"),
    "**Vimeo Profile:** " + (vimeoProfile || "N/A"),
    "", "---", "", "### Jekyll Front Matter (auto-generated)", "",
    "```yaml", frontMatter.join("\n"), "```",
    "", "---", "*Submitted via vjstv.com submission form*" + moderationNote,
  ].filter(function (l) { return l !== null; }).join("\n");

  const labels = ["submission", typeLabel];
  if (moderation.needsReview) labels.push("needs-review");
  if (!contact.sent) labels.push("needs-contact");

  try {
    const issue = await createIssue(env, issueTitle, issueBody, labels);
    if (issue.ok) {
      return json({
        success: true,
        issue_number: issue.data.number,
        issue_url: issue.data.html_url,
      }, 201, request, env);
    }
    return json({ success: false, error: "Failed to create submission. Please try again." }, 502, request, env);
  } catch (err) {
    return json({ success: false, error: "Server error. Please try again later." }, 500, request, env);
  }
}

function yamlStr(s) {
  return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ") + '"';
}

function fieldError(request, env, message, fields) {
  return json({ success: false, error: message, fields: fields }, 400, request, env);
}

async function handlePack(request, env, data) {
  const missing = missingFields(data, PACK_REQUIRED);
  if (missing.length > 0) {
    return fieldError(request, env, "Missing required fields.", missing);
  }
  if (!isAffirmative(data.rights_confirmed)) {
    return fieldError(request, env, "Please confirm you own the rights and accept the submission terms.", ["rights_confirmed"]);
  }

  const packName = String(data.pack_name).trim().slice(0, 200);
  const artist = String(data.artist).trim().slice(0, 200);
  const email = String(data.email).trim().slice(0, 254);
  const description = String(data.description).trim().slice(0, 5000);
  const resolution = String(data.resolution).trim().slice(0, 40);
  const format = String(data.format).trim().slice(0, 120);
  const frameRate = String(data.frame_rate).trim().toLowerCase();
  const pricing = String(data.pricing).trim().toLowerCase();
  const website = String(data.website || "").trim().slice(0, 500);

  if (!isValidEmail(email)) {
    return fieldError(request, env, "Please provide a valid email address.", ["email"]);
  }
  const clipCount = parseClipCount(data.clip_count);
  if (clipCount === null) {
    return fieldError(request, env, "Clip count must be a whole number between 1 and 10000.", ["clip_count"]);
  }
  if (PACK_FRAME_RATES.indexOf(frameRate) === -1) {
    return fieldError(request, env, "Please choose a frame rate from the list.", ["frame_rate"]);
  }
  if (PACK_PRICING.indexOf(pricing) === -1) {
    return fieldError(request, env, "Please choose free or paid.", ["pricing"]);
  }
  const previewCheck = validateVideoUrl(data.preview_url);
  if (!previewCheck.ok) {
    return fieldError(request, env, previewCheck.error.replace(/^Video URL/, "Preview reel URL"), ["preview_url"]);
  }
  const previewUrl = previewCheck.url;

  const moderation = await moderateContent(
    env,
    [packName, artist, description, format].join("\n"),
    "loop pack"
  );
  if (moderation.available && !moderation.approved && !moderation.needsReview) {
    return json({
      success: false,
      moderated: true,
      error: "Submission flagged by moderation: " + (moderation.reason || "Content policy violation."),
    }, 422, request, env);
  }

  const pricingLabel = pricing === "free" ? "Free" : "Paid (pricing to discuss)";
  const issueTitle = "[Loop Pack] " + packName + " – " + artist;

  // Full contact address goes to the private submissions inbox only.
  const contact = await deliverContact(env, email, "Loop pack submission: " + packName,
    "New loop pack submission",
    [["Pack", packName], ["Artist", artist], ["Preview reel", previewUrl]]);

  // Draft front matter for _loop_packs/. Specs are as declared by the
  // submitter and must be verified against the delivered files.
  const frontMatter = [
    "---",
    "layout: loop-pack",
    "title: " + yamlStr(packName),
    "artist: " + yamlStr(artist),
    "clip_count: " + clipCount,
    "resolution: " + yamlStr(resolution),
    "fps: " + (frameRate === "mixed" ? yamlStr("mixed") : frameRate),
    "formats: [" + yamlStr(format) + "]",
    "description: " + yamlStr(description),
    "---",
  ];

  const moderationNote = moderation.needsReview
    ? "\n\n> **AI Moderation:** Needs manual review (moderator unavailable or returned non-JSON)."
    : (moderation.confidence
      ? "\n\n> **AI Moderation:** Approved (confidence: " + (moderation.confidence * 100).toFixed(0) + "%)"
      : "");

  const issueBody = [
    "## Loop Pack Submission", "",
    "**Pack Name:** " + packName,
    "**Artist / Collective:** " + artist,
    contact.line,
    "**Preview Reel:** " + previewUrl,
    "**Clip Count:** " + clipCount,
    "**Resolution:** " + resolution,
    "**Frame Rate:** " + frameRate,
    "**Format / Codec:** " + format,
    "**Pricing Intent:** " + pricingLabel,
    "**Website:** " + (website || "N/A"),
    "**Rights & submission terms confirmed:** yes",
    "", "### Description", "", description, "",
    "---", "", "### Draft loop-pack front matter (verify specs against delivered files)", "",
    "```yaml", frontMatter.join("\n"), "```",
    "", "---", "*Submitted via vjstv.com loop pack submission form. Pack files were not uploaded; arrange delivery by email.*" + moderationNote,
  ].join("\n");

  const labels = ["submission", "loop-pack"];
  if (moderation.needsReview) labels.push("needs-review");
  if (!contact.sent) labels.push("needs-contact");

  try {
    const issue = await createIssue(env, issueTitle, issueBody, labels);
    if (issue.ok) {
      return json({
        success: true,
        submission_type: "pack",
        issue_number: issue.data.number,
        issue_url: issue.data.html_url,
      }, 201, request, env);
    }
    return json({ success: false, error: "Failed to create submission. Please try again." }, 502, request, env);
  } catch (err) {
    return json({ success: false, error: "Server error. Please try again later." }, 500, request, env);
  }
}
