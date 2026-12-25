#!/bin/sh
set -u
HOME_DIR=${DIABETES_NIGHTSCOUT_HOME:-$HOME/.diabetes-data/nightscout}
RT=$HOME_DIR/runtime
BASE=${1:-http://127.0.0.1:8425}
DB=${DIABETES_DB_PATH:-$HOME/.diabetes-data/diabetes.sqlite}
MAX_AGE=30
NODE=${NODE_BIN:-$(command -v node || true)}
fail=0
ok()  { echo "PASS  $*"; }
bad() { echo "FAIL  $*"; fail=1; }

SECRET=${API_SECRET:-}
if [ -z "$SECRET" ]; then
  SECRET=$(security find-generic-password -s diabetes-sqlite -a api-secret -w 2>/dev/null) || SECRET=
fi
if [ -z "$SECRET" ] && [ -z "${DIABETES_PROVE_WRAPPED:-}" ] && command -v infisical-run >/dev/null 2>&1; then
  DIABETES_PROVE_WRAPPED=1
  export DIABETES_PROVE_WRAPPED
  exec infisical-run diabetes-nightscout -- /bin/sh "$0" "$@"
fi
[ -n "$SECRET" ] || { echo "FAIL  API_SECRET and Keychain diabetes-sqlite/api-secret missing"; exit 1; }
H=$(printf '%s' "$SECRET" | shasum -a 1 | cut -d' ' -f1)
unset SECRET
[ ${#H} -eq 40 ] || { echo "FAIL  API secret hashing failed"; exit 1; }
authget() { printf 'header = "api-secret: %s"\n' "$H" | curl -sS -m 10 -K - "$@"; }

m=$(lsof -nP -iTCP:27017 -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $9}' | sort -u | tr '\n' ' ')
case "$m" in "127.0.0.1:27017 ") ok "mongod listens on 127.0.0.1:27017 only" ;; *) bad "mongod listeners: '${m:-none}'" ;; esac

code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$BASE/api/v1/status.json")
[ "$code" = 401 ] && ok "unauthenticated status.json -> 401" || bad "unauthenticated status.json -> $code (want 401)"

st=$(authget "$BASE/api/v1/status.json")
echo "$st" | "$NODE" -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);
console.log(`PASS  authenticated status.json: ${j.status} version ${j.version} bridge ${j.settings.enable.includes("bridge")?"ON":"OFF"}`)}
catch(e){console.log("FAIL  authenticated status.json unreadable");process.exit(1)}})' || fail=1

for page in /api-docs/ /api3-docs/; do
  code=$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$BASE$page")
  case "$code" in 200|30?) bad "$page is still served ($code): it ships its own copy of DOMPurify" ;; 000) bad "$page did not answer" ;; *) ok "$page is not served ($code)" ;; esac
done

newest=$(authget "$BASE/api/v1/entries.json?count=1")
echo "$newest" | "$NODE" -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=JSON.parse(s)[0];
if(!e){console.log("FAIL  Nightscout returned no SGV entries");process.exit(1)}
const age=Math.round((Date.now()-e.date)/60000),limit=Number(process.argv[1]),fresh=age<=limit;
console.log(`${fresh?"PASS":"FAIL"}  newest Nightscout SGV ${e.dateString} ${e.sgv} (${age} min ago, limit ${limit})`);
if(!fresh)process.exit(1)})' "$MAX_AGE" || fail=1

"$NODE" --experimental-sqlite --no-warnings -e '
const {DatabaseSync}=require("node:sqlite");const [file,limit]=process.argv.slice(1);
try{const newest=new DatabaseSync(file,{readOnly:true}).prepare("SELECT MAX(date_ms) AS ms FROM sgv").get().ms;
const age=Math.round((Date.now()-newest)/60000),fresh=newest!==null&&age<=Number(limit);
console.log(`${fresh?"PASS":"FAIL"}  newest SQLite SGV ${newest===null?"none":`${age} min ago`} (limit ${limit})`);
if(!fresh)process.exit(1)}catch(e){console.log("FAIL  SQLite archive: "+e.message);process.exit(1)}' "$DB" "$MAX_AGE" </dev/null || fail=1

cd "$RT/nightscout" && "$NODE" --no-deprecation -e '
const {MongoClient}=require("mongodb");(async()=>{
const c=await MongoClient.connect("mongodb://127.0.0.1:27017");const db=c.db("Nightscout");
const e=db.collection("entries"),t=db.collection("treatments");
const cut=Date.parse("2026-06-08T00:00:00-05:00");
const first=(await e.find().sort({date:1}).limit(1).toArray())[0];
console.log(`INFO  entries ${await e.countDocuments()} (before 2026-06-08 CT: ${await e.countDocuments({date:{$lt:cut}})}, first ${new Date(first.date).toISOString()})`);
console.log(`INFO  treatments ${await t.countDocuments()}, profile ${await db.collection("profile").countDocuments()}`);
await c.close()})().catch(e=>{console.log("FAIL  mongo: "+e.message);process.exit(1)})' || fail=1

[ $fail -eq 0 ] && echo "RESULT PASS" || echo "RESULT FAIL"
exit $fail
