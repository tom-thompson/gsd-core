'use strict';

// execute-phase's handle_branching must not drop local check-ins from a new phase branch (#2639). The git
// implementation forked off origin/<default> and warned when local was ahead (`git rev-list --count`). The Fossil
// port forks off the LOCAL default branch (`fossil branch new "$BRANCH_NAME" "$DEFAULT_BRANCH"`) after syncing, so
// check-ins not yet synced to the remote are on the new branch by construction; the workflow says so beside the
// fork. Was tests/execute-phase-branch-base-ahead-warning.test.cjs.

module.exports = {
  id: 'execute-phase-branch-base-ahead-warning',
  issue: '#2639',
  check(ctx) {
    ctx.doc('gsd-core/workflows/execute-phase.md')
      .has(/fossil branch new "\$BRANCH_NAME" "\$DEFAULT_BRANCH"/, 'handle_branching must fork the phase branch off the local $DEFAULT_BRANCH (fossil branch new "$BRANCH_NAME" "$DEFAULT_BRANCH"): a remote-only base would silently drop check-ins not yet synced')
      .has(/#2639[^\n]{0,500}LOCAL \$DEFAULT_BRANCH[^\n]{0,500}not yet synced/i, 'handle_branching must state that check-ins not yet synced to the remote stay on the new branch (#2639)');
  },
};
