#!/bin/bash
cd "$(dirname "$0")"
mkdir -p g3
run() { o=$1; v=$2; seed=$3; s=$(date +%s); node --max-old-space-size=6000 simrun.js g3/$o.json $v seed=$seed adoption.rate=1 > g3/$o.log 2>&1; echo "$o $(( $(date +%s)-s ))s exit=$?" >> g3/done.txt; }
for seed in 1 2 3; do for v in base bv1 slice240 all-v1 bcond gcseq m1 c4 tailm all-v2 all-v2,bnet560 bnet560; do
  run "${v//,/+}_s$seed" $v $seed & while [ $(jobs -r | wc -l) -ge 5 ]; do sleep 2; done; done; done
wait; echo ALLDONE >> g3/done.txt
