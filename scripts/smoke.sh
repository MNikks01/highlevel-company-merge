#!/usr/bin/env bash
# End-to-end smoke test against a running service: seed -> scan -> merge -> undo.
# Usage: BASE=http://localhost:3000 scripts/smoke.sh
set -euo pipefail
BASE=${BASE:-http://localhost:3000}
LOC=${LOC:-loc_smoke_$RANDOM}
j() { curl -sf -H "content-type: application/json" "$@"; }
field() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=($1)(JSON.parse(s));console.log(v)})"; }
wait_for() { for _ in $(seq 1 120); do out=$(curl -sf "$1"); echo "$out" | grep -q "$2" && { echo "$out"; return 0; }; sleep 0.5; done; echo "timeout waiting for $1" >&2; return 1; }

for _ in $(seq 1 60); do curl -sf "$BASE/readyz" >/dev/null && break; sleep 1; done
j -X POST "$BASE/v1/sandbox/seed" -d "{\"locationId\":\"$LOC\",\"companies\":2000}" >/dev/null
JOB=$(j -X POST "$BASE/v1/locations/$LOC/scans" | field 'x=>x.jobId')
wait_for "$BASE/v1/jobs/$JOB" '"status":"done"' >/dev/null
PAIR=$(curl -sf "$BASE/v1/locations/$LOC/duplicates?limit=1")
echo "candidates: $(echo "$PAIR" | field 'x=>x.total')"
A=$(echo "$PAIR" | field 'x=>x.items[0].company_a'); B=$(echo "$PAIR" | field 'x=>x.items[0].company_b')
PREVIEW=$(j -X POST "$BASE/v1/merges/preview" -d "{\"locationId\":\"$LOC\",\"companyA\":\"$A\",\"companyB\":\"$B\"}")
S=$(echo "$PREVIEW" | field 'x=>x.survivor.id'); L=$(echo "$PREVIEW" | field 'x=>x.loser.id')
MERGE=$(j -X POST "$BASE/v1/merges" -H "idempotency-key: smoke-$LOC" -d "{\"locationId\":\"$LOC\",\"survivorId\":\"$S\",\"loserId\":\"$L\"}" | field 'x=>x.id')
wait_for "$BASE/v1/merges/$MERGE" '"status":"completed"' | field 'x=>JSON.stringify(x.result)'
UNDO=$(j -X POST "$BASE/v1/merges/$MERGE/undo" | field 'x=>x.id')
wait_for "$BASE/v1/merges/$UNDO" '"status":"completed"' | field 'x=>JSON.stringify(x.result)'
curl -sf "$BASE/v1/merges/$MERGE/audit" | field 'x=>x.items.map(i=>i.action).join(" > ")'
echo "smoke OK"
