#!/usr/bin/env python3
"""
High-compatibility BitTorrent fetcher powered by libtorrent (same C++ engine as
qBittorrent / Deluge / seedboxes).

Supports:
  - BitTorrent v1 (hex & base32), v2 (btmh), and hybrid v1+v2 magnets
  - .torrent files
  - uTP + TCP, BEP-55 holepunching, Mainline DHT, PEX, MSE/PE (preferred)
  - Multi-tracker injection + live JSON progress events on stdout

Exit codes:
  0 = success (prints {"event":"done",...})
  2 = metadata timeout
  3 = stalled (no peers / no bytes)
  4 = libtorrent not installed
  5 = invalid input / other error
"""
import json
import os
import sys
import time

try:
    import libtorrent as lt
except ImportError:
    print(json.dumps({"event": "error", "code": "no_libtorrent", "message": "libtorrent is not installed"}))
    sys.exit(4)


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def main():
    if len(sys.argv) < 2:
        emit({"event": "error", "code": "invalid_args", "message": "missing config json"})
        sys.exit(5)

    cfg = json.loads(sys.argv[1])
    target = cfg.get("target") or ""
    save_dir = cfg.get("dir") or "."
    is_torrent_file = bool(cfg.get("isTorrentFile"))
    trackers = list(cfg.get("trackers") or [])
    metadata_sec = max(30, int(cfg.get("metadataSec") or 180))
    idle_sec = max(30, int(cfg.get("idleSec") or 120))
    max_conns = max(50, min(500, int(cfg.get("maxConns") or 300)))
    preferred = (cfg.get("preferredName") or "").strip().lower()
    os.makedirs(save_dir, exist_ok=True)

    settings = {
        "enable_dht": True,
        "enable_lsd": False,
        "enable_upnp": False,
        "enable_natpmp": False,
        "enable_incoming_utp": True,
        "enable_outgoing_utp": True,
        "enable_incoming_tcp": True,
        "enable_outgoing_tcp": True,
        "allow_multiple_connections_per_ip": True,
        "connections_limit": max_conns,
        "active_downloads": 4,
        "active_seeds": 0,
        "mixed_mode_algorithm": lt.enc_level.both if hasattr(lt, "enc_level") else 0,
        "listen_interfaces": "0.0.0.0:6881,[::]:6881",
        "dht_bootstrap_nodes": (
            "router.bittorrent.com:6881,"
            "dht.transmissionbt.com:6881,"
            "router.utorrent.com:6881,"
            "dht.libtorrent.org:25401"
        ),
        "user_agent": "qBittorrent/4.6.7",
        "peer_fingerprint": "-qB4670-",
        "announce_to_all_trackers": True,
        "announce_to_all_tiers": True,
        "connection_speed": 40,
        "torrent_connect_boost": 20,
        "auto_scrape_interval": 0,
    }
    # Prefer encrypted peers while still accepting plain (maximum swarm reach).
    try:
        settings["in_enc_policy"] = lt.enc_policy.enabled
        settings["out_enc_policy"] = lt.enc_policy.enabled
        settings["allowed_enc_level"] = lt.enc_level.both
    except Exception:
        pass
    try:
        settings["mixed_mode_algorithm"] = lt.settings_pack.peer_proportion
    except Exception:
        pass
    # Keep upload/seed minimal on ephemeral CI runners.
    try:
        settings["upload_rate_limit"] = 512 * 1024
    except Exception:
        pass

    ses = lt.session(settings)

    try:
        if is_torrent_file:
            info = lt.torrent_info(target)
            params = lt.add_torrent_params()
            params.ti = info
            params.save_path = save_dir
        else:
            params = lt.parse_magnet_uri(target)
            params.save_path = save_dir
        # Inject live working trackers ahead of stale ones.
        merged = []
        seen = set()
        for tr in trackers + list(getattr(params, "trackers", []) or []):
            t = str(tr).strip()
            if t and t not in seen:
                seen.add(t)
                merged.append(t)
        params.trackers = merged
        params.flags |= lt.torrent_flags.sequential_download
        handle = ses.add_torrent(params)
    except Exception as ex:
        emit({"event": "error", "code": "invalid_url", "message": str(ex)[:240]})
        sys.exit(5)

    t0 = time.monotonic()
    while not handle.status().has_metadata:
        if time.monotonic() - t0 > metadata_sec:
            emit({"event": "error", "code": "metadata_timeout", "message": "Timed out waiting for torrent details."})
            sys.exit(2)
        s = handle.status()
        emit({
            "event": "metadata",
            "peers": int(s.num_peers),
            "seeds": int(s.num_seeds),
        })
        time.sleep(2)

    ti = handle.torrent_file()
    fs_info = ti.files()
    num_files = fs_info.num_files()
    candidates = []
    for idx in range(num_files):
        fpath = fs_info.file_path(idx)
        fsize = fs_info.file_size(idx)
        if fsize > 0:
            candidates.append((idx, fpath, fsize))
    if not candidates:
        emit({"event": "error", "code": "empty_file", "message": "The torrent has no files to save."})
        sys.exit(5)

    chosen = None
    if preferred:
        for c in candidates:
            if os.path.basename(c[1]).lower() == preferred:
                chosen = c
                break
    if chosen is None:
        chosen = max(candidates, key=lambda c: c[2])

    chosen_idx, chosen_rel, chosen_size = chosen
    # Download only the chosen file when picking single largest file.
    priorities = [0] * num_files
    priorities[chosen_idx] = 7
    handle.prioritize_files(priorities)

    emit({
        "event": "ready",
        "name": os.path.basename(chosen_rel),
        "size": int(chosen_size),
        "relPath": chosen_rel,
        "totalFiles": num_files,
    })

    last_bytes = 0
    last_progress_at = time.monotonic()
    while True:
        s = handle.status()
        done_bytes = int(s.total_done)
        if done_bytes > last_bytes:
            last_bytes = done_bytes
            last_progress_at = time.monotonic()
        emit({
            "event": "progress",
            "bytes": done_bytes,
            "total": int(chosen_size),
            "peers": int(s.num_peers),
            "seeds": int(s.num_seeds),
            "speed": int(s.download_rate),
        })
        full_path = os.path.join(save_dir, chosen_rel)
        if s.is_finished or (done_bytes >= chosen_size and os.path.exists(full_path)):
            # Verify file exists on disk
            if os.path.exists(full_path) and os.path.getsize(full_path) > 0:
                emit({
                    "event": "done",
                    "path": full_path,
                    "name": os.path.basename(chosen_rel),
                    "size": int(os.path.getsize(full_path)),
                })
                sys.exit(0)
        if time.monotonic() - last_progress_at > idle_sec:
            emit({
                "event": "error",
                "code": "stalled",
                "message": "Torrent download stalled.",
                "peers": int(s.num_peers),
                "seeds": int(s.num_seeds),
            })
            sys.exit(3)
        time.sleep(2)


if __name__ == "__main__":
    main()
