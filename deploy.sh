#!/bin/bash
# Power Income AI -> Cloudflare Workers deploy (pure REST, no wrangler)
# Deploys: main worker + cron schedule + old-URL redirect worker.
# Secrets come from scripts/cf.env (git-ignored) or the environment:
#   CF_API_TOKEN, CF_ACCOUNT, ADMIN_KEY
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
[ -f "$DIR/scripts/cf.env" ] && source "$DIR/scripts/cf.env"
: "${CF_API_TOKEN:?export CF_API_TOKEN first}"
: "${CF_ACCOUNT:?export CF_ACCOUNT first}"
: "${ADMIN_KEY:?export ADMIN_KEY first}"

API="https://api.cloudflare.com/client/v4"
AUTH=(-H "Authorization: Bearer $CF_API_TOKEN")
NAME="power-income-ai"
BASE="$DIR"

echo "== 1) workers.dev subdomain"
SUB=$(curl -s "${AUTH[@]}" "$API/accounts/$CF_ACCOUNT/workers/subdomain" | python3 -c 'import sys,json;print(((json.load(sys.stdin).get("result") or {}) or {}).get("subdomain",""))')
[ -z "$SUB" ] && { echo "   NO SUBDOMAIN"; exit 1; }
echo "   subdomain: $SUB"

echo "== 2) KV namespaces (find, never duplicate)"
NS=$(curl -s "${AUTH[@]}" "$API/accounts/$CF_ACCOUNT/storage/kv/namespaces?per_page=100")
KV_ID=$(echo "$NS" | python3 -c '
import sys,json
for x in json.load(sys.stdin).get("result") or []:
    if x.get("title")=="power-income-kv": print(x["id"]); break
')
[ -z "$KV_ID" ] && {
  KV_ID=$(curl -s "${AUTH[@]}" -X POST -H "content-type: application/json" -d '{"title":"power-income-kv"}' "$API/accounts/$CF_ACCOUNT/storage/kv/namespaces" | python3 -c 'import sys,json;print((json.load(sys.stdin).get("result") or {}).get("id",""))')
}
[ -z "$KV_ID" ] && { echo "   KV FAILED"; exit 1; }
echo "   KV: $KV_ID (bind as KV; optionally add your old namespace as AIC for migration)"

echo "== 3) metadata with your ADMIN_KEY"
python3 - "$BASE/metadata.json" "$KV_ID" "$ADMIN_KEY" <<'PY'
import sys, json, pathlib
p, kv_id, ak = sys.argv[1], sys.argv[2], sys.argv[3]
m = json.loads(pathlib.Path(p).read_text())
for b in m.get("bindings", []):
    if b.get("type") == "kv_namespace" and b.get("name") == "KV":
        b["namespace_id"] = kv_id
    if b.get("name") == "ADMIN_KEY":
        b["text"] = ak
pathlib.Path(p).write_text(json.dumps(m, indent=2, ensure_ascii=False))
print("   metadata ready")
PY

echo "== 4) upload worker -> $NAME"
UP=$(curl -s "${AUTH[@]}" -X PUT "$API/accounts/$CF_ACCOUNT/workers/scripts/$NAME" \
  -F "metadata=@$BASE/metadata.json;type=application/json" \
  -F "worker.js=@$BASE/worker.js;type=application/javascript+module")
echo "$UP" | python3 -c 'import sys,json;r=json.load(sys.stdin);print("   upload:", "OK" if r.get("success") else r.get("errors"))' || exit 1

echo "== 5) enable workers.dev + cron (*/15, write-budget safe)"
curl -s "${AUTH[@]}" -X POST -H "content-type: application/json" -d '{"enabled":true}' "$API/accounts/$CF_ACCOUNT/workers/scripts/$NAME/subdomain" > /dev/null
curl -s "${AUTH[@]}" -X PUT -H "content-type: application/json" -d '[{"cron":"*/15 * * * *"}]' "$API/accounts/$CF_ACCOUNT/workers/scripts/$NAME/schedules" > /dev/null

echo "== 6) smoke"
sleep 5
URL="https://$NAME.$SUB.workers.dev"
echo "--- /api/health ---"; curl -s "$URL/api/health"; echo
echo ""
echo "MAIN_URL=$URL"
