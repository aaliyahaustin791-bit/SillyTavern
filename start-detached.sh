#!/usr/bin/env bash
# Start ST-Fork detached from the calling shell with stdout/stderr on a file.
# (A backgrounded server inheriting the caller's pipe wedges the event loop
#  once the caller goes away: every console write errors forever.)
cd "$HOME/ST-Fork" || exit 1
exec setsid node server.js --port 8010 >> "$HOME/ST-Fork/data/server.log" 2>&1 < /dev/null
