# Using MewPocket with ShareX & `userhash`

MewPocket is **Catbox-compatible** via `POST https://mew-pocket.de5.net/user/api.php`.
Files up to **20 MB** upload through `/user/api.php` and return a bare plain-text URL.

---

## 1. Where to find your `userhash`
1. Sign in at `https://mew-pocket.de5.net/user/login.php`.
2. Open **Settings** (`https://mew-pocket.de5.net/user/settings.php`).
3. Copy your **`userhash`** (or create a personal **API Token** `mwp_…` for Bearer auth).

---

## 2. ShareX Custom Uploader (`.sxcu`)

In ShareX: **Destinations → Custom uploader settings… → New**, then import or paste this JSON:

### Option A — Using `userhash`
```json
{
  "Version": "16.1.0",
  "Name": "MewPocket",
  "DestinationType": "ImageUploader, TextUploader, FileUploader",
  "RequestMethod": "POST",
  "RequestURL": "https://mew-pocket.de5.net/user/api.php",
  "Body": "MultipartFormData",
  "Arguments": {
    "reqtype": "fileupload",
    "userhash": "YOUR_USERHASH_HERE"
  },
  "FileFormName": "fileToUpload",
  "ResponseType": "Text",
  "URL": "$response$"
}
```

### Option B — Using personal API token (recommended)
```json
{
  "Version": "16.1.0",
  "Name": "MewPocket (API Token)",
  "DestinationType": "ImageUploader, TextUploader, FileUploader",
  "RequestMethod": "POST",
  "RequestURL": "https://mew-pocket.de5.net/user/api.php",
  "Headers": {
    "Authorization": "Bearer mwp_YOUR_TOKEN_HERE"
  },
  "Body": "MultipartFormData",
  "Arguments": {
    "reqtype": "fileupload"
  },
  "FileFormName": "fileToUpload",
  "ResponseType": "Text",
  "URL": "$response$"
}
```

### Option C — Anonymous (no account)
Remove the `"userhash"` line from Option A. Anonymous uploads cannot be deleted or added to albums later.

---

## 3. Temporary Uploads (Litterbox-compatible)
Use `reqtype: "fileupload"` with `time` set to `1h`, `12h`, `24h`, or `72h` on the Litterbox endpoint (or via the web uploader).

---

## 4. Quick `curl` Examples

**Upload with `userhash`:**
```bash
curl -F "reqtype=fileupload" \
     -F "userhash=YOUR_USERHASH_HERE" \
     -F "fileToUpload=@screenshot.png" \
     https://mew-pocket.de5.net/user/api.php
```

**Upload with API token:**
```bash
curl -H "Authorization: Bearer mwp_YOUR_TOKEN_HERE" \
     -F "reqtype=fileupload" \
     -F "fileToUpload=@screenshot.png" \
     https://mew-pocket.de5.net/user/api.php
```

**Delete files:**
```bash
curl -F "reqtype=deletefiles" \
     -F "userhash=YOUR_USERHASH_HERE" \
     -F "files=abc123.png xyz789.mp4" \
     https://mew-pocket.de5.net/user/api.php
```

**Rename / edit an album:**
```bash
curl -F "reqtype=editalbum" \
     -F "userhash=YOUR_USERHASH_HERE" \
     -F "short=ALBUM_CODE" \
     -F "title=New Title" \
     -F "desc=Optional description" \
     -F "files=abc123.png xyz789.mp4" \
     https://mew-pocket.de5.net/user/api.php
```

**Add files to an album:**
```bash
curl -F "reqtype=addtoalbum" \
     -F "userhash=YOUR_USERHASH_HERE" \
     -F "short=ALBUM_CODE" \
     -F "files=abc123.png" \
     https://mew-pocket.de5.net/user/api.php
```

---

## 5. Limits & Notes
- **`/user/api.php` max file size**: `20 MB` per file (larger files up to `2 GB` use the direct bucket upload flow on the website or Vault).
- **Blocked extensions**: `.exe`, `.scr`, `.doc`, `.jar`.
- **Rate limit**: `40` uploads / min per IP (configurable).
- **Security tip**: keep your `userhash` and API tokens private — anyone with them can manage your files and albums.
