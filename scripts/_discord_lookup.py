import json, re, sys, urllib.request

src = open(".github/workflows/catbox-fleet.yml", encoding="utf-8", errors="replace").read()
m = re.search(r"id = 'primary'; token = '([^']+)'", src)
if not m:
    print("primary token not found in fleet.yml"); sys.exit(1)
tok = m.group(1)
print(f"token len: {len(tok)}")

def api(path):
    req = urllib.request.Request(f"https://discord.com/api/v10{path}", headers={"Authorization": f"Bot {tok}"})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=20).read())
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code} on {path}: {e.read().decode()[:120]}")
        sys.exit(1)

guilds = api("/users/@me/guilds")
for g in guilds:
    print(f"GUILD {g['id']} {g['name']}")
    for c in api(f"/guilds/{g['id']}/channels"):
        if c["type"] in (0, 5):
            print(f"  CHANNEL {c['id']} #{c['name']}")
