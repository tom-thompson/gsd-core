'use strict';

/**
 * bash-block.cjs — find the one fenced ```bash block of a Markdown text that
 * contains a marker. Extracted from the retired pr-branch filter seam (the
 * `/gsd-pr-branch` workflow was retired with the Fossil port, ADR-XXXX §Phase 6);
 * the extractor itself is generic and other prompt tests use it.
 */

const { normalizeEol } = require('../../gsd-core/bin/lib/text-lines.cjs');

const BASH_FENCE_OPEN_RE = /^```bash\s*$/;
const BASH_FENCE_CLOSE_RE = /^```\s*$/;

/**
 * Return the verbatim body (fence markers stripped, EOLs normalized) of the
 * single ```bash block in `text` containing `marker`. Throws when the marker is
 * in zero blocks or more than one: each recipe must have one canonical form.
 * EOLs go through `normalizeEol` so a CRLF checkout cannot corrupt a heredoc
 * terminator when the body is fed to `bash -c`.
 */
const extractBashBlockContaining = (text, marker) => {
  if (typeof text !== 'string') {
    throw new Error('extractBashBlockContaining: expected the workflow text as a string');
  }

  const lines = text.split('\n');
  const matches = [];
  let i = 0;
  while (i < lines.length) {
    if (BASH_FENCE_OPEN_RE.test(lines[i])) {
      const bodyLines = [];
      let j = i + 1;
      while (j < lines.length && !BASH_FENCE_CLOSE_RE.test(lines[j])) {
        bodyLines.push(lines[j]);
        j += 1;
      }
      const body = normalizeEol(bodyLines.join('\n'));
      if (body.includes(marker)) {
        matches.push(body);
      }
      i = j + 1;
    } else {
      i += 1;
    }
  }

  if (matches.length === 0) {
    throw new Error(`no bash block found containing "${marker}"`);
  }
  if (matches.length > 1) {
    throw new Error(`"${marker}" found in ${matches.length} bash blocks — the recipe must have exactly one canonical form`);
  }

  return matches[0];
};

module.exports = { extractBashBlockContaining };
