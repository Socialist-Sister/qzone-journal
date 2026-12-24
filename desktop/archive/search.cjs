const { normalizeQzoneMentions } = require("../collector/qzone-parser.cjs");

// Keep the on-disk index and filtered exports on the same set of fields.
function archiveSearchText(entry) {
  const comments = Array.isArray(entry?.comments) ? entry.comments : [];
  const links = Array.isArray(entry?.links) ? entry.links : [];
  return [
    entry?.title, entry?.text, entry?.location,
    ...links.map((link) => link?.label),
    ...comments.flatMap((comment) => [
      comment?.authorName || comment?.author || comment?.name,
      comment?.text || comment?.content,
    ]),
  ].filter(Boolean).map(normalizeQzoneMentions).join(" ").toLocaleLowerCase("zh-CN");
}

module.exports = { archiveSearchText };
