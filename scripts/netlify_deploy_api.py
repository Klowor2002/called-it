#!/usr/bin/env python3
"""Deploy Called It dist/ to Netlify prod via the REST API + curl-style requests.

Why: the Netlify CLI's node-fetch cannot establish its proxy tunnel to
api.netlify.com in this VM (5s tunnel timeout, twice — same failure the
2026-11-30 gatekeeper deploy hit; curl/requests through the proxy works).
Same credential pattern as the parent's netlify_deploy.py: the saved token is
read in-process from ~/workspace/zkverify/netlify-auth-token.json and used
only in the Authorization header. NEVER prints the token.
"""
import io
import json
import os
import sys
import time
import zipfile

import requests

TOKEN_FILE = "/home/hatch/workspace/zkverify/netlify-auth-token.json"
SITE_ID = "596026d5-1de4-4b6e-98af-83960f8a1cf5"
DIST = "/home/hatch/workspace/build-contests/solana-perps/repo/app/dist"
API = "https://api.netlify.com/api/v1"

with open(TOKEN_FILE) as f:
    token = json.load(f)["access_token"]

headers = {"Authorization": f"Bearer {token}"}

# 1. Zip dist/ in memory.
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
    for root, _dirs, files in os.walk(DIST):
        for name in files:
            full = os.path.join(root, name)
            zf.write(full, os.path.relpath(full, DIST))
data = buf.getvalue()
print(f"ZIP_BYTES={len(data)}")

# 2. Create the deploy (zip upload).
r = requests.post(
    f"{API}/sites/{SITE_ID}/deploys",
    headers={**headers, "Content-Type": "application/zip"},
    data=data, timeout=300,
)
print("CREATE_HTTP=", r.status_code)
if r.status_code not in (200, 201):
    print(r.text[:500])
    sys.exit(1)
dep = r.json()
deploy_id = dep["id"]
print("DEPLOY_ID=", deploy_id)
print("DEPLOY_URL=", dep.get("deploy_ssl_url") or dep.get("url"))

# 3. Poll until ready.
for i in range(30):
    time.sleep(10)
    r = requests.get(f"{API}/sites/{SITE_ID}/deploys/{deploy_id}",
                      headers=headers, timeout=60)
    if r.status_code != 200:
        print(f"poll {i} HTTP {r.status_code}")
        continue
    d = r.json()
    state = d.get("state")
    print(f"poll {i} state={state}")
    if state == "ready":
        print("READY_URL=", d.get("ssl_url") or d.get("url"))
        break
    if state in ("error",):
        print("DEPLOY_STATE_ERROR", json.dumps(d)[:500])
        sys.exit(1)
else:
    print("POLL_TIMEOUT")
    sys.exit(1)
