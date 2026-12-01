#!/bin/bash
cd "$(dirname "$0")"
run() { o=$1; v=$2; seed=$3; s=$(date +%s); node --max-old-space-size=6000 simrun.js g/$o.json $v seed=$seed adoption.rate=1 > g/$o.log 2>&1; echo "$o $(( $(date +%s)-s ))s exit=$?" >> g/done.txt; }
jobs_list="base_s1:base:1 allv2_s1:all-v2:1 bcond_s1:bcond:1 gcseq_s1:gcseq:1 m1_s1:m1:1 tailm_s1:tailm:1 c4_s1:c4:1 bv1_s1:bv1:1 allv1_s1:all-v1:1 bnet_s1:all-v2,bnet560:1 base_s2:base:2 allv2_s2:all-v2:2"
for j in $jobs_list; do IFS=: read o v seed <<< "$j"; run $o $v $seed & while [ $(jobs -r | wc -l) -ge 4 ]; do sleep 2; done; done
wait; echo ALLDONE >> g/done.txt
