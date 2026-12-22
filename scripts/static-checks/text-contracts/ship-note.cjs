'use strict';

// ship.md's track_shipping step commits the STATE ship-note on the default branch after the merge and syncs it
// (#2138, Fossil port: there is no PR branch to push onto; `fossil sync` carries the check-in to the remote). The commit
// carries no CI skip token (#6173): a token in a check-in comment would suppress the runs the merge should trigger, so
// the #2783 wedge-recovery commit and its merge-state polling stay gone. The step still records the phase and the
// branch it shipped to, and writes only the activity line, never a Status (#5165). Was tests/ship-note.test.cjs.

// Every bracketed skip spelling CI hosts honor, plus the skip-checks trailer, matched bare so any value or spacing
// after the colon counts. tests/ship-note-no-skip-token.test.cjs imports these instead of keeping its own copy, and
// tests/text-contracts.batch8.test.cjs mutates in one row per alternative. The pattern is assembled so this file
// carries no literal token.
const SKIP_TOKENS = ['skip ci', 'ci skip', 'no ci', 'skip actions', 'actions skip'];
const SKIP_TOKEN_RE = new RegExp(`\\[(?:${SKIP_TOKENS.join('|')})\\]|skip-checks:`, 'i');
const RECOVERY_RE = /mergeStateStatus|--allow-empty/;

module.exports = {
  id: 'ship-note',
  issue: '#2138',
  check(ctx) {
    ctx.doc('gsd-core/workflows/ship.md')
      .step('track_shipping')
      .has(/gsd_run vcs sync/, 'track_shipping must sync the ship-note check-in to the remote so it is not local-only (#2138)')
      .lacks(SKIP_TOKEN_RE, 'the ship-note commit must carry no CI skip token (#6173)')
      .lacks(RECOVERY_RE, 'track_shipping must not poll a merge state or commit an empty recovery check-in (#6173)')
      .has(/ship phase \$\{PHASE_NUMBER\}[^\n]{0,500}\$\{BASE_BRANCH\}/, 'track_shipping must still commit the phase + target-branch ship-note into STATE')
      .has(/state\.update \$\{GSD_WS:\+--ws=\$\{GSD_WS##\* \}\} "Last Activity" "\$\(date \+%Y-%m-%d\) -- Phase \$\{PHASE_NUMBER\} shipped to \$\{BASE_BRANCH\}/, 'the activity line must carry the phase + target-branch description (#5165)')
      .lacks(/state\.update "Status"/, 'track_shipping must write the activity line only, no Status (#5165)');
  },
  SKIP_TOKENS,
  SKIP_TOKEN_RE,
  RECOVERY_RE,
};
