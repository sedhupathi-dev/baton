#!/bin/sh
# Example hook: start an AI agent when a run needs a takeover.
#
#   baton hook add --on run.needs_takeover --command "$PWD/examples/hooks/takeover-agent.sh"
#
# Baton runs it on its own machine with the event as JSON on stdin and BATON_RUN_ID, BATON_EVENT and BATON_HOME
# in the environment, so the agent's `baton …` commands reach the server through its local socket (no token).
# Replace `my-agent` with your agent's command and its options for running without a person;
# docs/agents.md is written for the agent to read.
set -eu
event=$(cat)
# A run that goes on by itself once its problem is solved (a person signing in, say) gets a few minutes first;
# call the agent only if it's still waiting with nobody in control.
if printf '%s' "$event" | grep -q '"resumesWhenSolved":true'; then
  sleep 180
  baton runs show "$BATON_RUN_ID" --json | grep -q '"status":"needs_takeover"' || exit 0
  baton runs show "$BATON_RUN_ID" --json | grep -q '"controller":null' || exit 0
fi
exec my-agent -p "Baton run $BATON_RUN_ID needs a takeover. Read docs/agents.md in the baton repo, then claim the \
run, look at the page, fix what's wrong and resume it at the right step. If you can't fix it safely, park it \
with a reason a person can act on." < /dev/null
