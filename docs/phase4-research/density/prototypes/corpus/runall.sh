#!/bin/sh
# Regenerates the three corpus runs (about 3-6 min each on 24 threads; run in parallel).
cd "$(dirname "$0")"
N="node --max-old-space-size=12000 capture.js"
$N runs/guild entangled-realm players=2000 adoption.rate=0.5 duration=900 seed=1 activity.posts=60 guilds.guildedShare=0.95 bnet.meanDegree=6 friends.meanDegree=8 > runs/guild.log 2>&1 &
$N runs/bnet  entangled-realm players=2000 adoption.rate=0.5 duration=900 seed=2 activity.posts=60 guilds.guildedShare=0.3 bnet.meanDegree=30 friends.meanDegree=15 > runs/bnet.log 2>&1 &
$N runs/gate  entangled-realm players=2400 adoption.rate=1 duration=900 seed=3 > runs/gate.log 2>&1 &
wait
