#!/bin/bash
# base (check against the control lane's g3/base) + integrated v2T and v3, seeds 1-3, gate point (adoption 1.0)
cd "$(dirname "$0")"; mkdir -p g; : > g/done.txt
run() { o=$1; v=$2; seed=$3; s=$(date +%s); node --max-old-space-size=6000 simint.js g/$o.json $v seed=$seed adoption.rate=1 > g/$o.log 2>&1; echo "$o $(( $(date +%s)-s ))s exit=$?" >> g/done.txt; }
for job in "base_s1 base 1" "int2_s1 int2 1" "int3_s1 int3 1" "int2_s2 int2 2" "int3_s2 int3 2" "int2_s3 int2 3" "int3_s3 int3 3" "int2+bnet560_s1 int2,bnet560 1" "int3+bnet560_s1 int3,bnet560 1"; do
  run $job & while [ $(jobs -r | wc -l) -ge 4 ]; do sleep 2; done; done
wait; echo ALLDONE >> g/done.txt
