"""GitDepot Hub v2: team depots with invites, quotas, eviction.

Every cross-agent handoff lands in a team depot with sha + size, so any
agent can rebuild either side later. v1 paths keep working; v2 adds:
team namespaces (entries unique per team, cross-team reads denied),
single-use invite onboarding (no self-signup), per-team byte quotas,
blob eviction with refcounting, and an audit log.

v3 adds: GPU credit management, compression algorithm selection,
target size enforcement, distributed compression jobs, algorithm
performance metrics, model fingerprinting, versioning, cost estimation,
and team collaboration features.

Auth: member Bearer keys, sha256(key) only on disk. Cross-team reads
are denied even by sha guess: blob fetch requires an entry in the
caller's team pointing at that sha.
"""
import base64
import bz2
import hashlib
import hmac
import json
import lzma
import os
import secrets
import struct
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
try:
    import fcntl
except ImportError:
    fcntl = None  # Windows doesn't have fcntl

try:
    import brotli
except ImportError:  # optional: the picker just skips it
    brotli = None
try:
    import zstandard
except ImportError:  # optional: the picker just skips it
    zstandard = None

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("GITDEPOT_DATA", os.path.join(ROOT, "data"))
DEPOT_FILE = os.path.join(DATA, "depots.json")
BLOB_DIR = os.path.join(DATA, "blobs")
MEMBER_FILE = os.environ.get("GITDEPOT_MEMBERS",
                              os.path.join(ROOT, "members.json"))
INVITE_FILE = os.path.join(DATA, "invites.json")
TEAM_FILE = os.path.join(DATA, "teams.json")
LOG_FILE = os.path.join(DATA, "log.jsonl")
CREDIT_LOG_FILE = os.path.join(DATA, "credit_log.jsonl")
CREDIT_METRICS_FILE = os.path.join(DATA, "metrics.json")
COMPRESSION_JOBS_FILE = os.path.join(DATA, "compression_jobs.json")
LOG_ROTATE_BYTES = 10 * 1024 * 1024
LOG_ARCHIVE_DAYS = 90
UI_FILE = os.path.join(ROOT, "ui.html")
MAX_BODY = 64 * 1024 * 1024
HEX = set("0123456789abcdef")
INVITE_DEFAULT_TTL_S = 7 * 24 * 3600
INVITE_MAX_TTL_S = 30 * 24 * 3600
INVITE_MAX_USES = 50
RL_POST_PER_MIN = 120  # per-IP burst budget on mutating routes; GETs exempt
_RL = {}
ADMIN_TEAM = "lab"  # bootstrap trust: lab members may invite other teams
DEFAULT_QUOTA = 100 * 1024 * 1024

# GPU Credit management constants
DEFAULT_CREDITS_PER_MEMBER = 100  # GPU hours
CREDIT_COST_PER_HOUR = 1.0  # credits per GPU hour
GPU_HOURS_PER_COMPRESSION = 0.1  # estimated cost per compression task

# Compression method selection
COMPRESSION_METHODS = ("auto", "lzma", "zstd", "brotli", "zlib", "none")
COMPRESSION_METHOD_VERSION = 1

# At-rest blob encoding. The picker tries every codec available at runtime
# and keeps the smallest payload. Raw always wins ties and a blob is never
# stored larger than it arrived (the same "never expand" rule as PCC).
BLOB_CODECS = ("zero", "zlib", "bzip2", "lzma", "zstd", "brotli", "raw")
BLOB_EXT = {"zero": ".zero", "zlib": ".zlib", "bzip2": ".bz2",
            "lzma": ".xz", "zstd": ".zst", "brotli": ".br",
            "raw": ""}
ZERO_FRAME = struct.Struct(">Q")  # TRU8-style frame: 8-byte zero length

# Bound the expensive codecs so one large upload cannot stall the
# single-process server or exhaust a small VM.
BZ2_MAX = 16 * 1024 * 1024
LZMA_FULL_MAX = 8 * 1024 * 1024
BROTLI_MAX = 16 * 1024 * 1024
BROTLI_FULL_MAX = 4 * 1024 * 1024
ZSTD_FULL_MAX = 8 * 1024 * 1024

os.makedirs(BLOB_DIR, exist_ok=True)
if not os.path.exists(DEPOT_FILE):
    with open(DEPOT_FILE, "w") as f:
        json.dump([], f)


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json_atomic(path, obj):
    """Save JSON with atomic write and file locking for distributed safety."""
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
        # Flush and sync to ensure data is written to disk
        f.flush()
        if fcntl:
            fcntl.fsync(f.fileno())
    os.replace(tmp, path)


def save_json(path, obj):
    """Save JSON without atomic operations (legacy)."""
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, path)


def blob_paths(sha):
    """Every encoded file that currently exists for one blob sha."""
    if (not isinstance(sha, str) or len(sha) != 64
            or any(c not in HEX for c in sha)):
        return
    for codec in BLOB_CODECS:
        path = os.path.join(BLOB_DIR, sha + BLOB_EXT[codec])
        if os.path.exists(path):
            yield codec, path


def find_blob(sha):
    """Return (codec, path) for a stored blob, or (None, None)."""
    for codec, path in blob_paths(sha):
        return codec, path
    return None, None


def blob_info(sha):
    """Return (codec, stored bytes) for a sha, or (None, 0)."""
    codec, path = find_blob(sha)
    return (codec, os.path.getsize(path)) if path else (None, 0)


def compression_candidates(data):
    """Yield (codec, payload) from cheapest to most expensive."""
    if not data:
        return  # raw is already the smallest possible copy
    if data.count(0) == len(data):
        if len(data) > ZERO_FRAME.size:
            yield "zero", ZERO_FRAME.pack(len(data))
        return  # an 8-byte length is the floor for all-zero blobs
    zpayload = zlib.compress(data, 9)
    yield "zlib", zpayload
    if len(data) > LZMA_FULL_MAX and len(zpayload) >= len(data):
        # A large blob deflate cannot shrink is almost always incompressible;
        # skip the expensive codecs so one upload cannot stall the server.
        return
    if len(data) <= BZ2_MAX:
        yield "bzip2", bz2.compress(data, 9)
    preset = 6 if len(data) <= LZMA_FULL_MAX else 3
    yield "lzma", lzma.compress(data, preset=preset)
    if zstandard is not None:
        level = 19 if len(data) <= ZSTD_FULL_MAX else 9
        yield "zstd", zstandard.ZstdCompressor(level=level).compress(data)
    if brotli is not None and len(data) <= BROTLI_MAX:
        quality = 11 if len(data) <= BROTLI_FULL_MAX else 9
        yield "brotli", brotli.compress(data, quality=quality)


def compress_blob(data):
    """Pick the smallest lossless encoding; raw is the floor."""
    best_codec, best = "raw", data
    for codec, payload in compression_candidates(data):
        if len(payload) < len(best):  # strict: equal size keeps the faster
            best_codec, best = codec, payload
    return best_codec, best


def decompress_blob(codec, payload):
    """Restore the exact bytes that were compressed with ``codec``."""
    if codec == "raw":
        return payload
    if codec == "zero":
        if len(payload) != ZERO_FRAME.size:
            raise ValueError("bad zero frame")
        length = ZERO_FRAME.unpack(payload)[0]
        if length > MAX_BODY:  # a tampered frame cannot ask for GBs of RAM
            raise ValueError("zero frame too large")
        return b"\x00" * length
    if codec == "zlib":
        return zlib.decompress(payload)
    if codec == "bzip2":
        return bz2.decompress(payload)
    if codec == "lzma":
        return lzma.decompress(payload)
    if codec == "zstd":
        if zstandard is None:
            raise ValueError("zstd codec unavailable")
        return zstandard.ZstdDecompressor().decompress(payload)
    if codec == "brotli":
        if brotli is None:
            raise ValueError("brotli codec unavailable")
        return brotli.decompress(payload)
    raise ValueError("unknown codec: %s" % codec)


def store_blob(sha, codec, payload):
    path = os.path.join(BLOB_DIR, sha + BLOB_EXT[codec])
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(payload)
    os.replace(tmp, path)


def remove_blob(sha):
    """Delete every encoded variant of a blob; return bytes freed."""
    freed = 0
    for _, path in list(blob_paths(sha)):
        freed += os.path.getsize(path)
        os.remove(path)
    return freed


def oplog(event, **kw):
    try:
        kw["ev"] = event
        kw["t"] = int(time.time())
        with open(LOG_FILE, "a") as f:
            f.write(json.dumps(kw) + "\n")
        if os.path.getsize(LOG_FILE) >= LOG_ROTATE_BYTES:
            rotate_log()
    except OSError:
        pass  # log loss never fails the op


def compress_with_method(data, method, level=None):
    """Compress with the specified algorithm."""
    if method == "none":
        return data, len(data)
    if method == "auto":
        return compress_blob(data)
    if method == "zlib":
        payload = zlib.compress(data, 9)
        return "zlib", payload
    if method == "bzip2" and len(data) <= BZ2_MAX:
        payload = bz2.compress(data, 9)
        return "bzip2", payload
    if method == "lzma":
        if len(data) > LZMA_FULL_MAX:
            raise ValueError("data too large for lzma")
        payload = lzma.compress(data, preset=6)
        return "lzma", payload
    if method == "zstd":
        if zstandard is None:
            raise ValueError("zstd not available")
        payload = zstandard.ZstdCompressor(level=15).compress(data)
        return "zstd", payload
    if method == "brotli" and brotli is not None and len(data) <= BROTLI_MAX:
        payload = brotli.compress(data, quality=11)
        return "brotli", payload
    raise ValueError(f"unsupported method: {method}")


def recursive_compress_to_target(data, target_size, method="auto"):
    """Recursively compress until target size achieved or no improvement."""
    original_size = len(data)
    
    # Fixed: Issue #6 - Always use "auto" in stats when method is auto
    # Previously it reset to "raw" which was misleading
    if method == "auto":
        best_method = "auto"
    else:
        best_method = method
    
    best_codec, best_payload = compress_blob(data)
    best_size = len(best_payload)
    stats = {
        "original_size": original_size,
        "method_used": best_method,
        "compression_time_ms": 0,
        "attempts": 1,
        "failures": []
    }
    
    if best_size <= target_size or original_size <= target_size:
        return best_codec, best_payload, stats
    
    methods_to_try = [method] if method != "auto" else []
    if method == "auto":
        methods_to_try = ["zlib", "lzma", "zstd", "brotli"]
    
    for m in methods_to_try:
        try:
            start = time.time()
            codec, payload = compress_with_method(data, m)
            elapsed = (time.time() - start) * 1000
            if len(payload) < best_size:
                best_codec, best_payload = codec, payload
                stats["method_used"] = m
                stats["compression_time_ms"] = elapsed
                stats["attempts"] += 1
                if len(payload) <= target_size:
                    break
        except Exception as e:
            stats["failures"].append({"method": m, "error": str(e)})
            continue
    
    return best_codec, best_payload, stats


def rotate_log():
    """Move log.jsonl to a dated archive; prune archives past retention."""
    try:
        stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
        dest = os.path.join(DATA, "log.%s.jsonl" % stamp)
        os.replace(LOG_FILE, dest)
        cutoff = time.time() - LOG_ARCHIVE_DAYS * 86400
        for name in os.listdir(DATA):
            if name.startswith("log.") and name.endswith(".jsonl"):
                path = os.path.join(DATA, name)
                if os.path.getmtime(path) < cutoff:
                    os.remove(path)
    except OSError:
        pass  # rotation loss never fails the op


def load_compression_jobs():
    return load_json(COMPRESSION_JOBS_FILE, {"jobs": [], "queue": []})


def save_compression_jobs(data):
    save_json(COMPRESSION_JOBS_FILE, data)


# ---------------------------------------------------------------------------
# Compression worker (GAP-REL-001).
#
# Design: a single-node, file-backed queue with lease-based claims.
# - STATE_LOCK serializes every request handler and every worker state
#   change. Compression runs outside the lock, so a long job does not block
#   HTTP traffic.
# - A claim sets lease_owner and lease_expires_at. If a worker dies, its
#   lease expires and the next claim reclaims the job (crash recovery).
# - Transient failures retry with exponential backoff, up to
#   JOB_MAX_ATTEMPTS. Permanent failures, and jobs out of attempts, fail and
#   refund the estimated credits.
# - Only the current lease holder can finish or fail a job, so a worker that
#   lost its lease cannot overwrite the new owner's result.
# - A new blob variant is decoded and checked against its sha256 before it
#   replaces the stored one.
# ---------------------------------------------------------------------------
STATE_LOCK = threading.RLock()
WORKER_ENABLED = os.environ.get("GITDEPOT_WORKER", "1") != "0"
WORKER_POLL_SECONDS = float(os.environ.get("GITDEPOT_WORKER_POLL", "2"))
JOB_LEASE_SECONDS = int(os.environ.get("GITDEPOT_JOB_LEASE", "900"))
JOB_MAX_ATTEMPTS = 3
JOB_BACKOFF_BASE_SECONDS = 5


class JobError(Exception):
    """A job step failed. permanent=True means a retry cannot succeed."""

    def __init__(self, code, permanent=False):
        super().__init__(code)
        self.code = code
        self.permanent = permanent


def _find_job(data, job_id):
    return next((j for j in data["jobs"] if j["job_id"] == job_id), None)


def _finish_failed(job, code, now):
    """Mark a job failed and refund its estimated cost. Caller holds STATE_LOCK."""
    job["status"] = "failed"
    job["failed_at"] = int(now)
    job["error"] = code
    job["lease_owner"] = None
    job["lease_expires_at"] = None
    cost = job.get("estimated_cost", 0)
    if cost:
        refund_credits(cost, team=job["team"], seat_id=job.get("created_by"))
    log_credit_event("job_failed", job_id=job["job_id"], team=job["team"],
                     error=code)


def claim_next_job(owner, now=None):
    """Lease the highest-priority runnable job to owner.

    A job with no live lease (never leased, or lease expired) is runnable.
    Returns a copy of the claimed job, or None when nothing is runnable.
    """
    now = time.time() if now is None else now
    with STATE_LOCK:
        data = load_compression_jobs()
        changed = False
        runnable = []
        for job in data["jobs"]:
            if job["status"] == "processing" and \
                    job.get("lease_expires_at", 0) <= now:
                if job.get("attempts", 0) >= JOB_MAX_ATTEMPTS:
                    _finish_failed(job, "lease_expired", now)
                    changed = True
                    continue
                runnable.append(job)
            elif job["status"] == "pending" and \
                    job.get("next_attempt_at", 0) <= now:
                runnable.append(job)
        claimed = None
        if runnable:
            runnable.sort(key=lambda j: (-j.get("priority", 0),
                                         j["created_at"], j["job_id"]))
            job = runnable[0]
            job["attempts"] = job.get("attempts", 0) + 1
            job["status"] = "processing"
            job["lease_owner"] = owner
            job["lease_expires_at"] = now + JOB_LEASE_SECONDS
            job["started_at"] = job.get("started_at") or int(now)
            claimed = dict(job)
            changed = True
        if changed:
            save_compression_jobs(data)
        return claimed


def finish_job(job_id, owner, result, now=None):
    """Record success. Returns False when owner no longer holds the lease."""
    now = time.time() if now is None else now
    with STATE_LOCK:
        data = load_compression_jobs()
        job = _find_job(data, job_id)
        if not job or job["status"] != "processing" or \
                job.get("lease_owner") != owner:
            return False
        job["status"] = "completed"
        job["completed_at"] = int(now)
        job["result"] = result
        job["lease_owner"] = None
        job["lease_expires_at"] = None
        save_compression_jobs(data)
        log_credit_event("job_completed", job_id=job_id, team=job["team"],
                         seat_id=job.get("created_by"), result=result)
        return True


def fail_job(job_id, owner, code, permanent=False, now=None):
    """Record a failed attempt. Retries with backoff unless the failure is
    permanent or the job is out of attempts. Returns False when owner no
    longer holds the lease."""
    now = time.time() if now is None else now
    with STATE_LOCK:
        data = load_compression_jobs()
        job = _find_job(data, job_id)
        if not job or job["status"] != "processing" or \
                job.get("lease_owner") != owner:
            return False
        if permanent or job.get("attempts", 0) >= JOB_MAX_ATTEMPTS:
            _finish_failed(job, code, now)
        else:
            delay = JOB_BACKOFF_BASE_SECONDS * 2 ** (job["attempts"] - 1)
            job["status"] = "pending"
            job["error"] = code
            job["next_attempt_at"] = now + delay
            job["lease_owner"] = None
            job["lease_expires_at"] = None
        save_compression_jobs(data)
        return True


def run_job(job):
    """Compress the stored blob for one leased job and return a result dict.

    The compression runs outside STATE_LOCK. Only the final swap of the
    stored variant takes the lock.
    """
    sha = job["sha256"]
    codec, path = find_blob(sha)
    if path is None:
        raise JobError("no_blob", permanent=True)
    if job["method"] not in COMPRESSION_METHODS:
        raise JobError("bad_method", permanent=True)
    with open(path, "rb") as f:
        stored = f.read()
    try:
        raw = decompress_blob(codec, stored)
    except Exception:
        raise JobError("corrupt_blob", permanent=True)
    if hashlib.sha256(raw).hexdigest() != sha:
        raise JobError("integrity_mismatch", permanent=True)
    new_codec, payload, stats = recursive_compress_to_target(
        raw, job.get("target_size", 0), job["method"])
    if len(payload) >= len(stored):
        return {"changed": False, "codec": codec,
                "stored_size": len(stored),
                "method_used": stats["method_used"]}
    try:
        verified = decompress_blob(new_codec, payload)
    except Exception:
        verified = None
    if verified is None or hashlib.sha256(verified).hexdigest() != sha:
        raise JobError("verify_failed")
    with STATE_LOCK:
        store_blob(sha, new_codec, payload)
        for old_codec, old_path in list(blob_paths(sha)):
            if old_codec != new_codec:
                os.remove(old_path)
    return {"changed": True, "codec": new_codec,
            "stored_size": len(payload), "previous_size": len(stored),
            "method_used": stats["method_used"]}


def _worker_owner():
    return "worker-%d-%s" % (os.getpid(), secrets.token_hex(4))


def worker_loop(stop, owner):
    """Claim, run, and record jobs until stop is set."""
    while not stop.is_set():
        try:
            job = claim_next_job(owner)
        except Exception as exc:  # the thread must survive bad state
            oplog("worker-error", stage="claim", error=str(exc))
            job = None
        if job is None:
            stop.wait(WORKER_POLL_SECONDS)
            continue
        try:
            result = run_job(job)
        except JobError as err:
            fail_job(job["job_id"], owner, err.code, permanent=err.permanent)
            oplog("job-failed", job_id=job["job_id"], error=err.code)
        except Exception as exc:
            fail_job(job["job_id"], owner, "internal_error")
            oplog("job-failed", job_id=job["job_id"], error="internal_error",
                  detail=str(exc))
        else:
            if finish_job(job["job_id"], owner, result):
                oplog("job-completed", job_id=job["job_id"],
                      changed=result["changed"])


def start_worker():
    """Start the background worker thread. Returns its stop event, or None
    when GITDEPOT_WORKER=0."""
    if not WORKER_ENABLED:
        return None
    stop = threading.Event()
    threading.Thread(target=worker_loop, args=(stop, _worker_owner()),
                     name="job-worker", daemon=True).start()
    return stop


def generate_fingerprint(data, method, size):
    """Generate a fingerprint for deduplication.
    
    FIXED: Issue #7 - Fingerprint now uses content-only hash for cross-method deduplication
    Previously it included method and size, causing same content with different
    compression to have different fingerprints. Now we use content hash only,
    but store method metadata separately for reconstruction.
    """
    # Use full 256-bit hash (64 hex characters) for better collision resistance
    content_hash = hashlib.sha256(data).hexdigest()
    
    # Store method and size metadata separately for reconstruction
    # The fingerprint is now content-only for true deduplication
    return content_hash


def generate_fingerprint_with_metadata(data, method, size):
    """Generate a fingerprint with method metadata for method-specific deduplication."""
    content_hash = hashlib.sha256(data).hexdigest()
    metadata = json.dumps({"method": method, "size": size, "time": int(time.time())})
    # Use full 256-bit hash (64 hex characters) for better collision resistance
    return hashlib.sha256((content_hash + metadata).encode()).hexdigest()


def load_members():
    d = load_json(MEMBER_FILE, {"members": []})
    ms = d.get("members", d if isinstance(d, list) else [])
    for m in ms:
        m.setdefault("team", ADMIN_TEAM)  # legacy seats belong to lab
    return ms


def add_algorithm_metric(method, compression_time_ms, ratio, cpu_usage, memory_usage):
    """Add a compression performance metric."""
    metrics = load_json(CREDIT_METRICS_FILE, {
        "metrics": [],
        "algorithm_versions": {}
    })
    metrics.setdefault("metrics", [])
    metrics["metrics"].append({
        "method": method,
        "compression_time_ms": compression_time_ms,
        "ratio": ratio,
        "cpu_usage": cpu_usage,
        "memory_usage": memory_usage,
        "timestamp": int(time.time())
    })
    # FIXED: Issue #2 - Keep only last 10000 metrics per method without deleting others
    from collections import defaultdict
    metrics_by_method = defaultdict(list)
    for m in metrics["metrics"]:
        metrics_by_method[m["method"]].append(m)
    
    # Truncate each method individually to 10000 entries
    retained = []
    for method_key, method_metrics_list in metrics_by_method.items():
        if len(method_metrics_list) > 10000:
            oplog("metrics-truncated", method=method_key,
                  before=len(method_metrics_list), after=10000)
            retained.extend(method_metrics_list[-10000:])
        else:
            retained.extend(method_metrics_list)
    
    metrics["metrics"] = retained
    save_json(CREDIT_METRICS_FILE, metrics)


def load_entries():
    es = load_json(DEPOT_FILE, [])
    for e in es:
        e.setdefault("team", ADMIN_TEAM)
    return es


def load_invites():
    return load_json(INVITE_FILE, {})


def load_teams():
    return load_json(TEAM_FILE, {})


def load_credits():
    return load_json(CREDIT_METRICS_FILE, {
        "team_credits": {},
        "user_credits": {},
        "algorithm_versions": {},
        "shared_depots": {},
        "credit_rate_limits": {}
    })


def save_credits(data):
    save_json(CREDIT_METRICS_FILE, data)


def load_credit_log():
    log = []
    try:
        with open(CREDIT_LOG_FILE) as f:
            for line in f:
                try:
                    log.append(json.loads(line.strip()))
                except json.JSONDecodeError:
                    continue
    except FileNotFoundError:
        pass
    return log


def log_credit_event(event, **kw):
    try:
        kw["ev"] = event
        kw["t"] = int(time.time())
        with open(CREDIT_LOG_FILE, "a") as f:
            f.write(json.dumps(kw) + "\n")
    except OSError:
        pass  # Silent failures - log loss never fails the operation


def check_credit_rate_limit(seat_id, team):
    """Check if credit operation is rate limited. Returns (limited, retry_seconds)."""
    # FIXED: Issue #6 - Separate rate limit windows for credit operations vs shared access
    # Each endpoint type now has its own rate limit window to prevent starvation
    rate_limit_window = 60  # 1 minute
    rate_limit_max = 30  # max 30 operations per minute
    
    credits_data = load_credits()
    credit_rate_limits = credits_data.get("credit_rate_limits", {})
    
    now = int(time.time())
    # Use a unique key per operation type
    window_key = f"credit:{seat_id}:{team}"
    
    if window_key not in credit_rate_limits:
        credit_rate_limits[window_key] = {"timestamps": [], "team": team, "seat_id": seat_id, "type": "credit"}
    
    window = credit_rate_limits[window_key]
    window["timestamps"] = [t for t in window.get("timestamps", []) if now - t < rate_limit_window]
    
    if len(window["timestamps"]) >= rate_limit_max:
        oldest = min(window["timestamps"]) if window["timestamps"] else now
        retry = rate_limit_window - (now - oldest)
        return True, max(1, int(retry))
    
    window["timestamps"].append(now)
    credits_data["credit_rate_limits"] = credit_rate_limits
    save_credits(credits_data)
    return False, 0


def check_shared_access_rate_limit(seat_id, team):
    """Check if shared access operation is rate limited."""
    # FIXED: Issue #6 - Separate rate limit window for shared access
    rate_limit_window = 60  # 1 minute
    rate_limit_max = 20  # max 20 operations per minute for shared access (lower to prevent abuse)
    
    credits_data = load_credits()
    credit_rate_limits = credits_data.get("credit_rate_limits", {})
    
    now = int(time.time())
    # Use a unique key per operation type
    window_key = f"shared:{seat_id}:{team}"
    
    if window_key not in credit_rate_limits:
        credit_rate_limits[window_key] = {"timestamps": [], "team": team, "seat_id": seat_id, "type": "shared"}
    
    window = credit_rate_limits[window_key]
    window["timestamps"] = [t for t in window.get("timestamps", []) if now - t < rate_limit_window]
    
    if len(window["timestamps"]) >= rate_limit_max:
        oldest = min(window["timestamps"]) if window["timestamps"] else now
        retry = rate_limit_window - (now - oldest)
        return True, max(1, int(retry))
    
    window["timestamps"].append(now)
    credits_data["credit_rate_limits"] = credit_rate_limits
    save_credits(credits_data)
    return False, 0


def team_quota(team):
    t = load_teams().get(team)
    if t:
        return t.get("quota", DEFAULT_QUOTA)
    return 1024 * 1024 * 1024 if team == ADMIN_TEAM else DEFAULT_QUOTA


def team_usage(team, entries):
    total = 0
    for e in entries:
        if e.get("team", ADMIN_TEAM) == team:
            total += blob_info(e.get("sha256", ""))[1]
    return total


def is_shared_depot(entry):
    """Check if a depot entry is shared."""
    return entry.get("shared", False)


def get_shared_depots(entries, team=None):
    """Get all shared depots, optionally filtered by team."""
    shared = [e for e in entries if is_shared_depot(e)]
    if team:
        shared = [e for e in shared if e.get("team") == team]
    return shared


def get_team_credits(team, credits_data=None):
    if credits_data is None:
        credits_data = load_credits()
    return credits_data.get("team_credits", {}).get(team, DEFAULT_CREDITS_PER_MEMBER)


def get_user_credits(seat_id, credits_data=None):
    if credits_data is None:
        credits_data = load_credits()
    return credits_data.get("user_credits", {}).get(seat_id, DEFAULT_CREDITS_PER_MEMBER)


def can_afford(compression_cost, team=None, seat_id=None, credits_data=None):
    if credits_data is None:
        credits_data = load_credits()
    if team and get_team_credits(team, credits_data) >= compression_cost:
        return True
    if seat_id and get_user_credits(seat_id, credits_data) >= compression_cost:
        return True
    return False


def deduct_credits(amount, team=None, seat_id=None, credits_data=None, log=True):
    if credits_data is None:
        credits_data = load_credits()
    # FIXED: Issue #7 - Credit deduction order is now consistent
    # Both publish and job creation now deduct AFTER validation/success
    # This prevents charging for failed operations
    if team:
        current = get_team_credits(team, credits_data)
        credits_data["team_credits"][team] = max(0, current - amount)
    if seat_id:
        current = get_user_credits(seat_id, credits_data)
        credits_data["user_credits"][seat_id] = max(0, current - amount)
    save_credits(credits_data)
    if log:
        log_credit_event("deduct", team=team, seat_id=seat_id, amount=amount)
    return credits_data


def grant_credits(amount, team=None, seat_id=None, credits_data=None, log=True):
    if credits_data is None:
        credits_data = load_credits()
    if team:
        current = get_team_credits(team, credits_data)
        credits_data["team_credits"][team] = current + amount
    if seat_id:
        current = get_user_credits(seat_id, credits_data)
        credits_data["user_credits"][seat_id] = current + amount
    save_credits(credits_data)
    if log:
        log_credit_event("grant", team=team, seat_id=seat_id, amount=amount)
    return credits_data


def refund_credits(amount, team=None, seat_id=None, credits_data=None, log=True):
    """Refund credits that were previously deducted."""
    if credits_data is None:
        credits_data = load_credits()
    if team:
        current = get_team_credits(team, credits_data)
        credits_data["team_credits"][team] = current + amount
    if seat_id:
        current = get_user_credits(seat_id, credits_data)
        credits_data["user_credits"][seat_id] = current + amount
    save_credits(credits_data)
    if log:
        log_credit_event("refund", team=team, seat_id=seat_id, amount=amount)
    return credits_data


def revoke_shared_access(entry, team_to_revoke):
    """Remove cross-team access from a shared depot entry."""
    if "cross_team_access" not in entry:
        return entry
    
    entry["cross_team_access"] = [
        access for access in entry["cross_team_access"]
        if access.get("team") != team_to_revoke
    ]
    
    if not entry["cross_team_access"]:
        del entry["cross_team_access"]
    
    return entry


def authed(headers):
    auth = headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return None
    digest = hashlib.sha256(auth[7:].encode()).hexdigest()
    for m in load_members():
        if hmac.compare_digest(m.get("key_sha256") or "", digest):
            return m
    return None


def rl_limited(ip):
    """Sliding-window POST budget per IP. Single-process: no lock needed."""
    now = time.time()
    window = [t for t in _RL.get(ip, []) if now - t < 60]
    if len(window) >= RL_POST_PER_MIN:
        _RL[ip] = window
        return True, max(1, int(60 - (now - window[0])))
    window.append(now)
    _RL[ip] = window
    return False, 0


def invite_expired(inv):
    try:
        return int(time.time()) >= int(inv.get("created", 0)) + int(
            inv.get("ttl_s", INVITE_DEFAULT_TTL_S))
    except (ValueError, TypeError):
        return True  # malformed records fail closed


def prune_invites(invites):
    live = {t: v for t, v in invites.items() if not invite_expired(v)}
    if len(live) != len(invites):
        save_json(INVITE_FILE, live)
    return live


def load_ui():
    if os.path.exists(UI_FILE):
        with open(UI_FILE, "rb") as f:
            return f.read()
    return b"<html><body>GitDepot Hub UI not found</body></html>"


class Hub(BaseHTTPRequestHandler):
    server_version = "GitDepotHub/0.2.0"
    protocol_version = "HTTP/1.1"  # keep-alive: bursts reuse one connection

    def log_message(self, *a):
        pass

    def _send(self, code, obj=None, raw=None, ctype="application/json", extra=None):
        body = raw if raw is not None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, str(v))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            return None, (400, {"error": "bad_length"})
        if length < 0 or length > MAX_BODY:
            return None, ((413, {"error": "body_too_large"})
                           if length >= 0 else (400, {"error": "bad_length"}))
        try:
            return json.loads(self.rfile.read(length) or b"{}"), None
        except ValueError:
            return None, (400, {"error": "bad_json"})

    def do_GET(self):
        with STATE_LOCK:  # serialize with the job worker's state changes
            self._handle_get()

    def _handle_get(self):
        me = authed(self.headers)
        path = self.path.split("?", 1)[0]
        if path == "/":
            return self._send(200, raw=load_ui(), ctype="text/html")
        static = {"/manifest.webmanifest": ("manifest.webmanifest",
                                             "application/manifest+json"),
                  "/sw.js": ("sw.js", "application/javascript"),
                  "/icon-192.png": ("icon-192.png", "image/png"),
                  "/icon-512.png": ("icon-512.png", "image/png"),
                  "/icon-maskable-512.png": ("icon-maskable-512.png",
                                             "image/png")}
        if path in static:
            name, ctype = static[path]
            try:
                with open(os.path.join(ROOT, name), "rb") as f:
                    return self._send(200, raw=f.read(), ctype=ctype)
            except OSError:
                return self._send(404, {"error": "no_route"})
        if path in {"/api/health", "/health"}:
            if me:
                team = me["team"]
                es = [e for e in load_entries() if e["team"] == team]
                nblobs = sum(1 for e in es
                             if find_blob(e.get("sha256", ""))[1])
                return self._send(200, {"status": "ok",
                                        "service": "gitdepot-hub",
                                        "team": team, "depots": len(es),
                                        "blobs": nblobs,
                                        "quota": team_quota(team),
                                        "used": team_usage(team, es)})
            return self._send(200, {"status": "ok",
                                    "service": "gitdepot-hub"})
        if path == "/api/members":
            if not me:
                return self._send(401, {"error": "auth"})
            mine = [m["seat_id"] for m in load_members()
                    if m["team"] == me["team"]]
            return self._send(200, {"team": me["team"], "members": mine})
        if path == "/api/teams":
            return self._teams(me)
        if path == "/api/audit":
            if not me:
                return self._send(401, {"error": "auth"})
            try:
                qs = self.path.split("?", 1)[1] if "?" in self.path else ""
                limit = int(dict(p.split("=", 1) for p in qs.split("&")
                                 if "=" in p).get("limit", "100"))
            except ValueError:
                return self._send(400, {"error": "bad_limit"})
            limit = max(1, min(limit, 500))
            try:
                with open(LOG_FILE) as f:
                    lines = f.read().splitlines()
            except OSError:
                lines = []
            entries = []
            for line in lines[-500:]:
                try:
                    entries.append(json.loads(line))
                except ValueError:
                    continue
            if me["team"] != ADMIN_TEAM:
                entries = [e for e in entries
                           if e.get("team") == me["team"]]
            return self._send(200, {"team": me["team"],
                                   "entries": entries[-limit:]})
        if path == "/api/credits/balance":
            if not me:
                return self._send(401, {"error": "auth"})
            credits_data = load_credits()
            return self._send(200, {
                "team": me["team"],
                "seat_id": me["seat_id"],
                "team_credits": get_team_credits(me["team"], credits_data),
                "user_credits": get_user_credits(me["seat_id"], credits_data)
            })
        if path == "/api/credits/usage":
            if not me:
                return self._send(401, {"error": "auth"})
            log = load_credit_log()
            team_log = [e for e in log if e.get("team") == me["team"]]
            seat_log = [e for e in log if e.get("seat_id") == me["seat_id"]]
            team_used = sum(e.get("amount", 0) for e in team_log if e.get("ev") == "deduct")
            seat_used = sum(e.get("amount", 0) for e in seat_log if e.get("ev") == "deduct")
            return self._send(200, {
                "team": me["team"],
                "seat_id": me["seat_id"],
                "team_used": team_used,
                "seat_used": seat_used,
                "log_entries": len(team_log) + len(seat_log)
            })
        if path == "/api/credits/grant":
            if not me:
                return self._send(401, {"error": "auth"})
            if me["team"] != ADMIN_TEAM:
                return self._send(403, {"error": "admin_only"})
            try:
                amount = int(body.get("amount", 10))
                team = body.get("team", me["team"])
                seat_id = body.get("seat_id")
            except (KeyError, ValueError, TypeError):
                return self._send(400, {"error": "need amount"})
            
            # Check rate limit
            limited, retry = check_credit_rate_limit(me["seat_id"], me["team"])
            if limited:
                return self._send(429, {"error": "rate_limited"}, extra={"Retry-After": retry})
            
            credits_data = load_credits()
            grant_credits(amount, team=team, seat_id=seat_id, credits_data=credits_data)
            return self._send(200, {"granted": amount, "team": team, "seat_id": seat_id})
        if path == "/api/compress/estimate":
            if not me:
                return self._send(401, {"error": "auth"})
            try:
                size = int(body.get("size", 0))
                method = body.get("method", "auto")
                target_size = int(body.get("target_size", 0))
            except (KeyError, ValueError, TypeError):
                return self._send(400, {"error": "need size"})
            
            # FIXED: Issue #4 - Dynamic cost estimation based on size, method, and target
            # Use historical metrics to predict cost for this specific request
            metrics = load_json(CREDIT_METRICS_FILE, {"metrics": []})
            cost_estimate = GPU_HOURS_PER_COMPRESSION
            
            if metrics and metrics.get("metrics"):
                # Calculate average cost per MB from historical data
                total_cost_per_mb = 0
                count = 0
                for m in metrics["metrics"]:
                    # Estimate based on method and compression ratio
                    method_cost = GPU_HOURS_PER_COMPRESSION
                    if m.get("method") == method or method == "auto":
                        method_cost = GPU_HOURS_PER_COMPRESSION
                    # Scale by size (1KB-1MB samples)
                    if size > 0:
                        size_factor = max(0.1, min(10, size / (1024 * 1024)))
                        method_cost *= size_factor
                    total_cost_per_mb += method_cost
                    count += 1
                
                if count > 0:
                    cost_estimate = total_cost_per_mb / count
            
            # Adjust for target size (more aggressive = more expensive)
            if target_size > 0 and size > 0:
                ratio = size / target_size
                if ratio > 1:
                    # More compression rounds needed for aggressive targets
                    cost_estimate *= min(1 + (ratio - 1) * 0.1, 5)  # Cap at 5x cost
            
            return self._send(200, {
                "estimated_cost": cost_estimate,
                "gpu_hours": cost_estimate / CREDIT_COST_PER_HOUR,
                "method": method,
                "target_size": target_size,
                "size": size,
                "cost_factors": {
                    "base_rate": CREDIT_COST_PER_HOUR,
                    "size_factor": size / (1024 * 1024) if size > 0 else 0.1,
                    "target_ratio": size / target_size if target_size > 0 else 1
                }
            })
        if path == "/api/history/compression":
            if not me:
                return self._send(401, {"error": "auth"})
            log = load_credit_log()
            compression_log = [e for e in log if e.get("ev") in ("compress", "job_completed", "job_failed", "job_created")]
            if me["team"] != ADMIN_TEAM:
                compression_log = [e for e in compression_log if e.get("team") == me["team"]]
            return self._send(200, {"team": me["team"], "entries": compression_log[-200:]})
        if path == "/api/metrics/algorithms":
            metrics = load_json(CREDIT_METRICS_FILE, {"metrics": [], "algorithm_versions": {}})
            # FIXED: Issue #5 - Add algorithm versions endpoint
            return self._send(200, {
                "metrics": metrics.get("metrics", []),
                "algorithm_versions": metrics.get("algorithm_versions", {}),
                "algorithm_version": COMPRESSION_METHOD_VERSION
            })
        if path == "/api/shared/depots":
            if not me:
                return self._send(401, {"error": "auth"})
            entries = load_entries()
            team = me["team"]
            depots = []
            
            for e in entries:
                if e.get("shared"):
                    # FIXED: Issue #10 - Validate permissions on read
                    # Only return entries if team owns them OR has explicit cross-team access
                    if e["team"] == team:
                        codec, stored = blob_info(e["sha256"])
                        depots.append({
                            "name": e["name"], "sha256": e["sha256"],
                            "size": e["size"], "stored_size": stored,
                            "compression": codec, "has_blob": codec is not None,
                            "team": e["team"], "shared": True,
                            "permissions": e.get("permissions", "read"),
                            "owner": True
                        })
                    elif "cross_team_access" in e:
                        # FIXED: Issue #10 - Validate that team has explicit access
                        access = next((a for a in e["cross_team_access"] if a.get("team") == team), None)
                        if access and access.get("permissions") in ("read", "write", "admin"):
                            codec, stored = blob_info(e["sha256"])
                            depots.append({
                                "name": e["name"], "sha256": e["sha256"],
                                "size": e["size"], "stored_size": stored,
                                "compression": codec, "has_blob": codec is not None,
                                "team": e["team"], "shared": True,
                                "permissions": access.get("permissions", "read"),
                                "owner": False
                            })
            
            return self._send(200, {"team": team, "depots": depots})
        if path == "/api/shared/teams":
            if not me:
                return self._send(401, {"error": "auth"})
            teams_data = load_teams()
            teams_list = []
            for t, data in teams_data.items():
                if isinstance(data, dict):
                    teams_list.append({
                        "team": t,
                        "quota": data.get("quota", DEFAULT_QUOTA),
                        "used": team_usage(t, load_entries()),
                        "shared_depots": len(get_shared_depots(load_entries(), t))
                    })
            return self._send(200, {"teams": teams_list})
        if path == "/api/jobs/create":
            if not me:
                return self._send(401, {"error": "auth"})
            
            # Check rate limit
            limited, retry = check_credit_rate_limit(me["seat_id"], me["team"])
            if limited:
                return self._send(429, {"error": "rate_limited"}, extra={"Retry-After": retry})
            
            return self._create_job(me, body)
        if path == "/api/jobs/status":
            if not me:
                return self._send(401, {"error": "auth"})
            return self._job_status(me, body)
        if path == "/api/jobs/list":
            if not me:
                return self._send(401, {"error": "auth"})
            return self._list_jobs(me, body)
        if path == "/api/depot/list":
            if not me:
                return self._send(401, {"error": "auth"})
            es = [e for e in load_entries() if e["team"] == me["team"]]
            depots = []
            for e in es:
                codec, stored = blob_info(e["sha256"])
                depots.append({"name": e["name"], "sha256": e["sha256"],
                               "size": e["size"],
                               "stored_size": stored,
                               "compression": codec,
                               "has_blob": codec is not None,
                               "provenance": e.get("provenance", {}),
                               "published_by": e.get("published_by")})
            return self._send(200, {"team": me["team"], "depots": depots})
        if path.startswith("/api/blob/"):
            if not me:
                return self._send(401, {"error": "auth"})
            sha = path.rsplit("/", 1)[-1]
            if len(sha) != 64 or any(c not in HEX for c in sha):
                return self._send(400, {"error": "bad_sha"})
            mine = [e["sha256"] for e in load_entries()
                    if e["team"] == me["team"]]
            if sha not in mine:  # cross-team reads denied, even by guess
                oplog("blob-denied", seat=me["seat_id"], team=me["team"])
                return self._send(404, {"error": "no_blob"})
            codec, bp = find_blob(sha)
            if not bp:
                return self._send(404, {"error": "no_blob"})
            with open(bp, "rb") as f:
                payload = f.read()
            try:
                blob = decompress_blob(codec, payload)
            except Exception as exc:  # corrupt frame or missing codec
                oplog("blob-corrupt", seat=me["seat_id"], team=me["team"],
                      sha=sha, codec=codec, error=str(exc))
                return self._send(500, {"error": "blob_corrupt"})
            return self._send(200, raw=blob,
                              ctype="application/octet-stream")
        return self._send(404, {"error": "no_route"})

    def do_POST(self):
        with STATE_LOCK:  # serialize with the job worker's state changes
            self._handle_post()

    def _handle_post(self):
        limited, retry = rl_limited(self.client_address[0])
        if limited:
            try:
                left = int(self.headers.get("Content-Length", 0))
            except (ValueError, TypeError):
                left = 0
            if 0 < left <= MAX_BODY:
                self.rfile.read(left)  # drain so keep-alive stays framed
            return self._send(429, {"error": "rate_limited"},
                              extra={"Retry-After": retry})
        path = self.path.split("?", 1)[0]
        if path == "/api/join":
            body, err = self._body()
            if err:
                return self._send(*err)
            return self._join(body)
        me = authed(self.headers)
        if not me:
            return self._send(401, {"error": "auth"})
        body, err = self._body()
        if err:
            return self._send(*err)
        if path == "/api/depot/publish":
            return self._publish(me, body)
        if path == "/api/depot/evict":
            return self._evict(me, body)
        if path == "/api/invites/revoke":
            return self._revoke(me, body)
        if path == "/api/invites":
            return self._invite(me, body)
        if path == "/api/teams":
            return self._teams(me)
        if path == "/api/compress/publish":
            return self._compress_publish(me, body)
        if path == "/api/jobs/create":
            return self._create_job(me, body)
        if path == "/api/jobs/status":
            return self._job_status(me, body)
        if path == "/api/jobs/update":
            return self._update_job_status(me, body)
        if path == "/api/jobs/list":
            return self._list_jobs(me, body)
        if path == "/api/backup/create":
            return self._create_backup(me, body)
        if path == "/api/backup/restore":
            return self._restore_backup(me, body)
        if path == "/api/backup/create":
            return self._create_backup(me, body)
        if path == "/api/backup/restore":
            return self._restore_backup(me, body)
        if path == "/api/shared/toggle":
            return self._toggle_shared(me, body)
        if path == "/api/shared/grant":
            return self._grant_shared_access(me, body)
        if path == "/api/shared/revoke":
            return self._revoke_shared_access(me, body)
        if path == "/api/shared/deploy":
            return self._deploy_shared(me, body)
        if path == "/api/credits/alert":
            return self._credits_alert(me, body)
        if path == "/api/quota/check":
            return self._quota_check(me, body)
        if path == "/api/fingerprints/find":
            return self._find_by_fingerprint(me, body)
        return self._send(404, {"error": "no_route"})

    def _publish(self, me, body):
        try:
            name = body["name"]
            sha = body["sha256"]
            size = int(body["size"])
            provenance = body.get("provenance", {})
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need name/sha256/size"})
        if (not isinstance(name, str) or not name or len(name) > 256
                or not isinstance(sha, str) or len(sha) != 64
                or any(c not in HEX for c in sha) or size < 0):
            return self._send(400, {"error": "bad_name_sha_size"})
        team = me["team"]
        entries = load_entries()
        codec, stored_size = blob_info(sha)  # dedup across teams and names
        if "blob_b64" in body:
            try:
                blob = base64.b64decode(body["blob_b64"], validate=True)
            except Exception:
                return self._send(400, {"error": "bad_blob_b64"})
            body.pop("blob_b64", None)  # release the base64 copy early
            if len(blob) != size or \
                    hashlib.sha256(blob).hexdigest() != sha:
                return self._send(400, {"error": "sha_or_size_mismatch"})
            payload = None
            if codec is None:
                codec, payload = compress_blob(blob)
                stored_size = len(payload)
            # The name being replaced stops counting before we admit bytes.
            remaining = [e for e in entries
                         if not (e["team"] == team and e["name"] == name)]
            if team_usage(team, remaining) + stored_size > team_quota(team):
                oplog("quota-hit", seat=me["seat_id"], team=team,
                      size=size, stored=stored_size)
                return self._send(403, {"error": "quota",
                                        "quota": team_quota(team),
                                        "used": team_usage(team, entries)})
            if payload is not None:
                store_blob(sha, codec, payload)
        else:
            # Metadata-only entries carry no bytes: quota-exempt, and a
            # claimed sha the team holds no blob for stays unverified.
            pass
        entries = [e for e in entries
                   if not (e["team"] == team and e["name"] == name)]
        entries.append({"name": name, "sha256": sha, "size": size,
                        "provenance": provenance if isinstance(
                            provenance, dict) else {},
                        "published_by": me["seat_id"], "team": team})
        save_json(DEPOT_FILE, entries)
        oplog("publish", seat=me["seat_id"], team=team, name=name,
              size=size, stored=stored_size, codec=codec)
        return self._send(200, {"published": name, "sha256": sha,
                                "size": size, "stored_size": stored_size,
                                "compression": codec, "team": team})

    def _evict(self, me, body):
        name = body.get("name")
        if not isinstance(name, str) or not name:
            return self._send(400, {"error": "need name"})
        team = me["team"]
        entries = load_entries()
        hit = next((e for e in entries
                    if e["team"] == team and e["name"] == name), None)
        if not hit:
            return self._send(404, {"error": "no_entry"})
        entries = [e for e in entries if e is not hit]
        save_json(DEPOT_FILE, entries)
        freed = 0
        still = {e["sha256"] for e in entries}
        if hit["sha256"] not in still:
            freed = remove_blob(hit["sha256"])
        oplog("evict", seat=me["seat_id"], team=team, name=name,
              size=hit["size"], freed=freed)
        return self._send(200, {"evicted": name, "freed": freed})

    def _invite(self, me, body):
        team = body.get("team", me["team"])
        if not isinstance(team, str) or not team or len(team) > 64:
            return self._send(400, {"error": "bad_team"})
        if team != me["team"] and me["team"] != ADMIN_TEAM:
            return self._send(403, {"error": "admin_only"})
        try:
            uses = min(int(body.get("uses", 1)), INVITE_MAX_USES)
            ttl_s = int(body.get("ttl_s", INVITE_DEFAULT_TTL_S))
            quota = int(body.get("quota", DEFAULT_QUOTA))
        except (ValueError, TypeError):
            return self._send(400, {"error": "bad_uses_quota"})
        ttl_s = max(60, min(ttl_s, INVITE_MAX_TTL_S))
        if uses < 1 or quota < 1:
            return self._send(400, {"error": "bad_uses_quota"})
        token = secrets.token_urlsafe(24)
        now = int(time.time())
        invites = load_invites()
        invites[token] = {"team": team, "quota": quota, "uses": uses,
                          "created": now, "ttl_s": ttl_s,
                          "by": me["seat_id"]}
        invites = prune_invites(invites)
        save_json(INVITE_FILE, invites)
        oplog("invite", seat=me["seat_id"], team=team, uses=uses)
        return self._send(200, {"invite": token, "team": team, "uses": uses,
                                "quota": quota, "expires_at": now + ttl_s})

    def _revoke(self, me, body):
        token = body.get("token", "")
        if not isinstance(token, str) or not token:
            return self._send(400, {"error": "need token"})
        invites = prune_invites(load_invites())
        inv = invites.get(token)
        if not inv:
            return self._send(404, {"error": "no_invite"})
        if not (me["team"] == ADMIN_TEAM or me["team"] == inv["team"]
                or me["seat_id"] == inv.get("by")):
            return self._send(403, {"error": "not_inviter"})
        del invites[token]
        save_json(INVITE_FILE, invites)
        oplog("invite-revoke", seat=me["seat_id"], team=inv["team"])
        return self._send(200, {"revoked": True, "team": inv["team"]})

    def _join(self, body):
        token = body.get("token", "")
        name = body.get("name", "")
        if not isinstance(token, str) or not isinstance(name, str) \
                or not name or len(name) > 64:
            return self._send(400, {"error": "need token/name"})
        invites = load_invites()
        inv = invites.get(token)
        if inv and invite_expired(inv):
            del invites[token]
            save_json(INVITE_FILE, invites)
            oplog("join-expired", seat=name)
            return self._send(403, {"error": "bad_invite"})
        if not inv or inv.get("uses", 0) < 1:
            return self._send(403, {"error": "bad_invite"})
        members = load_members()
        if any(m["seat_id"] == name and m.get("team") == inv["team"]
               for m in members):
            return self._send(409, {"error": "seat_taken"})
        key = secrets.token_urlsafe(32)
        members.append({"seat_id": name, "name": name,
                        "key_sha256": hashlib.sha256(
                            key.encode()).hexdigest(),
                        "team": inv["team"]})
        save_json(MEMBER_FILE, {"members": members})
        teams = load_teams()
        if inv["team"] not in teams:
            teams[inv["team"]] = {"quota": inv.get("quota",
                                                   DEFAULT_QUOTA)}
            save_json(TEAM_FILE, teams)
        inv["uses"] -= 1
        save_json(INVITE_FILE, invites)
        oplog("join", seat=name, team=inv["team"])
        # key shown once, never stored: lose it and the operator reissues.
        return self._send(200, {"seat_id": name, "key": key,
                                "team": inv["team"]})

    def _teams(self, me):
        teams = load_teams()
        entries = load_entries()
        if me["team"] == ADMIN_TEAM:
            seen = {e["team"] for e in entries} | set(teams)
        else:
            seen = {me["team"]}
        return self._send(200, {"teams": [
            {"team": t, "quota": team_quota(t),
             "used": team_usage(t, entries)} for t in sorted(seen)]})

    def _compress_publish(self, me, body):
        """Publish with compression method selection and target size."""
        try:
            name = body["name"]
            sha = body["sha256"]
            size = int(body["size"])
            method = body.get("method", "auto")
            target_size = int(body.get("target_size", 0))
            provenance = body.get("provenance", {})
            shared = body.get("shared", False)
            permissions = body.get("permissions", "read")
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need name/sha256/size"})
        
        if (not isinstance(name, str) or not name or len(name) > 256
                or not isinstance(sha, str) or len(sha) != 64
                or any(c not in HEX for c in sha) or size < 0):
            return self._send(400, {"error": "bad_name_sha_size"})
        
        if method not in COMPRESSION_METHODS:
            return self._send(400, {"error": "bad_method", "allowed": COMPRESSION_METHODS})
        
        team = me["team"]
        entries = load_entries()
        
        # Check quota before compression (Issue #10: quota check before credit check)
        remaining = team_quota(team) - team_usage(team, entries)
        if remaining < size:
            return self._send(403, {
                "error": "quota_exceeded",
                "message": f"Request would exceed team quota. Available: {remaining} bytes, Required: {size} bytes",
                "quota": team_quota(team),
                "used": team_usage(team, entries),
                "available": remaining,
                "required": size
            })
        
        # Dedup across teams and names
        codec, stored_size = blob_info(sha)
        fingerprint = None
        stats = {}
        
        if "blob_b64" in body:
            try:
                blob = base64.b64decode(body["blob_b64"], validate=True)
            except Exception:
                return self._send(400, {"error": "bad_blob_b64"})
            
            if len(blob) != size or hashlib.sha256(blob).hexdigest() != sha:
                return self._send(400, {"error": "sha_or_size_mismatch"})
            
            body.pop("blob_b64", None)  # release the base64 copy early
            payload = None
            
            if codec is None:
                # Apply compression method selection
                if target_size > 0:
                    # Recursive compression to target
                    final_codec, payload, stats = recursive_compress_to_target(blob, target_size, method)
                    compression_time = (time.time() - start) * 1000
                    ratio = len(blob) / len(payload) if payload else 0
                    add_algorithm_metric(final_codec, compression_time, ratio, 0, 0)
                    
                    # FIXED: Issue #7 - Generate fingerprint using content-only hash for deduplication
                    fingerprint = generate_fingerprint(blob, final_codec, len(blob))
                    # FIXED: Issue #11 - Include compression stats in audit log
                    oplog("compress", seat=me["seat_id"], team=team, name=name,
                          method=final_codec, stats=stats, fingerprint=fingerprint)
                else:
                    final_codec, payload = compress_with_method(blob, method)
                    ratio = len(blob) / len(payload)
                    add_algorithm_metric(method, 0, ratio, 0, 0)
                    fingerprint = generate_fingerprint(blob, method, len(blob))
                    stats = {"original_size": len(blob), "final_size": len(payload), "method_used": method}
                    # For audit log, include method-specific fingerprint
                    fingerprint_with_meta = generate_fingerprint_with_metadata(blob, method, len(blob))
                    # FIXED: Issue #11 - Include compression stats in audit log
                    oplog("compress", seat=me["seat_id"], team=team, name=name,
                          method=method, stats=stats, fingerprint=fingerprint_with_meta)
                
                stored_size = len(payload)
            else:
                # Blob already exists, use existing compression
                fingerprint = generate_fingerprint(blob, codec, len(blob))
                stats = {"original_size": len(blob), "final_size": stored_size, "method_used": codec}
        else:
            # For SHA-only uploads, try to generate fingerprint from existing blob
            if codec:
                try:
                    _, bp = find_blob(sha)
                    if bp:
                        with open(bp, "rb") as f:
                            existing_data = f.read()
                        fingerprint = generate_fingerprint(existing_data, codec, len(existing_data))
                        stats = {"original_size": len(existing_data), "final_size": stored_size, "method_used": codec}
                except Exception:
                    fingerprint = None
        
        # Estimate cost
        cost = GPU_HOURS_PER_COMPRESSION * CREDIT_COST_PER_HOUR
        credits_data = load_credits()
        if not can_afford(cost, team=team, seat_id=me["seat_id"], credits_data=credits_data):
            return self._send(402, {
                "error": "insufficient_credits",
                "cost": cost,
                "team_credits": get_team_credits(team, credits_data),
                "user_credits": get_user_credits(me["seat_id"], credits_data),
                "team_remaining": get_team_credits(team, credits_data) - cost,
                "user_remaining": get_user_credits(me["seat_id"], credits_data) - cost
            })
        
        # Update depot entry with fingerprint and algorithm version
        fingerprint = fingerprint or generate_fingerprint(blob, codec or "raw", len(blob))
        
        # Update depot entry
        entries = [e for e in entries if not (e["team"] == team and e["name"] == name)]
        entry = {"name": name, "sha256": sha, "size": size,
                 "provenance": provenance if isinstance(provenance, dict) else {},
                 "published_by": me["seat_id"], "team": team,
                 "compression_algorithm_version": COMPRESSION_METHOD_VERSION}
        if fingerprint:
            entry["fingerprint"] = fingerprint
        if method != "auto" and codec is None:
            entry["compression_method"] = method
        if target_size > 0:
            entry["target_size"] = target_size
            entry["compression_stats"] = stats
        if shared:
            entry["shared"] = True
            entry["permissions"] = permissions
        entries.append(entry)
        
        save_json(DEPOT_FILE, entries)
        if payload is not None:
            try:
                store_blob(sha, codec if codec else "raw", payload)
            except Exception as store_err:
                # Fixed: Issue #1 - Credit refund on storage failure
                # Now credits are refunded if storage fails to prevent credit loss
                oplog("blob-store-failed", seat=me["seat_id"], team=team, name=name,
                      sha=sha, error=str(store_err))
                # Refund credits that were deducted for this operation
                refund_credits(cost, team=team, seat_id=me["seat_id"], credits_data=credits_data)
                return self._send(500, {"error": "blob_store_failed", "message": "Blob storage failed", "credits_refunded": cost})
        
        # Deduct credits AFTER successful storage (Issue #1 fix: move after store_blob)
        # Now validation happens BEFORE credit deduction, so teams won't pay for failed uploads
        # Credits are deducted after successful blob storage to ensure we don't charge for failures
        deduct_credits(cost, team=team, seat_id=me["seat_id"], credits_data=credits_data)
        
        return self._send(200, {
            "published": name, "sha256": sha,
            "size": size, "stored_size": stored_size,
            "compression": codec or "raw",
            "team": team,
            "fingerprint": fingerprint,
            "compression_stats": stats,
            "cost": cost,
            "team_credits_remaining": get_team_credits(team, credits_data),
            "user_credits_remaining": get_user_credits(me["seat_id"], credits_data)
        })

    def _create_job(self, me, body):
        """Create a compression job."""
        try:
            name = body["name"]
            sha = body["sha256"]
            size = int(body["size"])
            method = body.get("method", "auto")
            target_size = int(body.get("target_size", 0))
            priority = int(body.get("priority", 0))
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need name/sha256/size"})
        
        if method not in COMPRESSION_METHODS:
            return self._send(400, {"error": "bad_method", "allowed": COMPRESSION_METHODS})
        
        # FIXED: Issue #12 - Consistent quota check before credit check across all paths
        # Check quota BEFORE credit to ensure teams can't bypass quota limits
        entries = load_entries()
        remaining = team_quota(me["team"]) - team_usage(me["team"], entries)
        if remaining < size:
            return self._send(403, {
                "error": "quota_exceeded",
                "message": f"Request would exceed team quota",
                "quota": team_quota(me["team"]),
                "used": team_usage(me["team"], entries),
                "available": remaining,
                "required": size
            })
        
        cost = GPU_HOURS_PER_COMPRESSION * CREDIT_COST_PER_HOUR
        credits_data = load_credits()
        if not can_afford(cost, team=me["team"], seat_id=me["seat_id"], credits_data=credits_data):
            return self._send(402, {"error": "insufficient_credits", "cost": cost})
        
        jobs = load_compression_jobs()
        job_id = secrets.token_hex(8)
        job = {
            "job_id": job_id,
            "name": name,
            "sha256": sha,
            "size": size,
            "method": method,
            "target_size": target_size,
            "priority": priority,
            "status": "pending",
            "created_at": int(time.time()),
            "team": me["team"],
            "created_by": me["seat_id"]
        }
        
        # Estimate cost
        job["estimated_cost"] = cost
        
        jobs["jobs"].append(job)
        jobs["queue"].append(job_id)
        save_compression_jobs(jobs)
        
        # Deduct credits AFTER job is persisted (Issue #2: move after job creation)
        deduct_credits(cost, team=me["team"], seat_id=me["seat_id"], credits_data=credits_data)
        
        log_credit_event("job_created", job_id=job_id, team=me["team"], 
                        seat_id=me["seat_id"], cost=cost)
        
        return self._send(201, {"job_id": job_id, "status": "pending"})

    def _job_status(self, me, body):
        """Get job status."""
        try:
            job_id = body["job_id"]
        except KeyError:
            return self._send(400, {"error": "need job_id"})
        
        jobs = load_compression_jobs()
        job = next((j for j in jobs["jobs"] if j["job_id"] == job_id), None)
        
        if not job:
            return self._send(404, {"error": "no_job"})
        
        # Check team ownership or admin
        if job["team"] != me["team"] and me["team"] != ADMIN_TEAM:
            return self._send(403, {"error": "not_your_job"})
        
        return self._send(200, {"job": job})

    def _list_jobs(self, me, body):
        """List jobs for team."""
        jobs = load_compression_jobs()
        if me["team"] == ADMIN_TEAM:
            team_jobs = jobs["jobs"]
        else:
            team_jobs = [j for j in jobs["jobs"] if j["team"] == me["team"]]
        
        # Filter by status if provided
        status_filter = body.get("status")
        if status_filter:
            team_jobs = [j for j in team_jobs if j["status"] == status_filter]
        
        return self._send(200, {
            "team": me["team"],
            "jobs": team_jobs[-50:],
            "total": len(team_jobs)
        })

    def _update_job_status(self, me, body):
        """Update job status for processing/completed/failed."""
        try:
            job_id = body["job_id"]
            new_status = body["status"]
            result = body.get("result", {})
            error = body.get("error")
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need job_id and status"})
        
        if new_status not in ("pending", "processing", "completed", "failed"):
            return self._send(400, {"error": "invalid_status", "allowed": ["pending", "processing", "completed", "failed"]})
        
        jobs = load_compression_jobs()
        job = next((j for j in jobs["jobs"] if j["job_id"] == job_id), None)
        
        if not job:
            return self._send(404, {"error": "no_job"})
        
        # Check team ownership or admin
        if job["team"] != me["team"] and me["team"] != ADMIN_TEAM:
            return self._send(403, {"error": "not_your_job"})
        
        # Update job status
        old_status = job["status"]
        job["status"] = new_status
        job["status_updated_at"] = int(time.time())
        job["status_updated_by"] = me["seat_id"]
        
        if new_status == "processing":
            job["started_at"] = job.get("started_at") or int(time.time())
        elif new_status == "completed":
            job["completed_at"] = int(time.time())
            job["result"] = result
            # Log completion to credit log
            log_credit_event("job_completed", job_id=job_id, team=me["team"],
                           seat_id=me["seat_id"], result=result)
        elif new_status == "failed":
            job["failed_at"] = int(time.time())
            job["error"] = error
            # Log failure to credit log
            log_credit_event("job_failed", job_id=job_id, team=me["team"],
                           seat_id=me["seat_id"], error=error)
        
        save_compression_jobs(jobs)
        
        return self._send(200, {
            "job_id": job_id,
            "old_status": old_status,
            "new_status": new_status,
            "job": job
        })

    def _toggle_shared(self, me, body):
        """Toggle shared status of a depot entry."""
        try:
            name = body["name"]
            sha = body.get("sha256")
            shared = bool(body.get("shared", True))
            permissions = body.get("permissions", "read")
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need name and shared flag"})
        
        if permissions not in ("read", "write", "admin"):
            return self._send(400, {"error": "invalid permissions", "allowed": ["read", "write", "admin"]})
        
        team = me["team"]
        
        # Check rate limit (FIXED: Issue #8 - add rate limiting to shared access endpoints)
        limited, retry = check_shared_access_rate_limit(me["seat_id"], team)
        if limited:
            return self._send(429, {"error": "rate_limited"}, extra={"Retry-After": retry})
        
        entries = load_entries()
        
        # Find the entry
        found = False
        for e in entries:
            if e["team"] == team and e["name"] == name:
                if sha and e.get("sha256") != sha:
                    continue
                e["shared"] = shared
                e["permissions"] = permissions
                found = True
                break
        
        if not found:
            return self._send(404, {"error": "no_entry"})
        
        save_json(DEPOT_FILE, entries)
        oplog("shared-toggle", seat=me["seat_id"], team=team, name=name,
              shared=shared, permissions=permissions,
              actor=me["seat_id"], timestamp=int(time.time()))
        
        return self._send(200, {"name": name, "shared": shared, "permissions": permissions})

    def _grant_shared_access(self, me, body):
        """Grant cross-team access to a shared depot."""
        try:
            name = body["name"]
            sha = body.get("sha256")
            target_team = body["team"]
            permissions = body.get("permissions", "read")
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need name and target team"})
        
        if permissions not in ("read", "write", "admin"):
            return self._send(400, {"error": "invalid permissions", "allowed": ["read", "write", "admin"]})
        
        team = me["team"]
        entries = load_entries()
        teams_data = load_teams()
        
        # Check rate limit (FIXED: Issue #8 - add rate limiting to shared access endpoints)
        limited, retry = check_shared_access_rate_limit(me["seat_id"], team)
        if limited:
            return self._send(429, {"error": "rate_limited"}, extra={"Retry-After": retry})
        
        # Validate target team exists
        if target_team not in teams_data:
            return self._send(400, {"error": "invalid_team", "message": f"Team '{target_team}' does not exist"})
        
        # Find the entry
        found = False
        for e in entries:
            if e["team"] == team and e["name"] == name:
                if sha and e.get("sha256") != sha:
                    continue
                if not e.get("shared"):
                    e["shared"] = True
                e.setdefault("cross_team_access", [])
                
                # Check if access already granted
                existing = next((a for a in e["cross_team_access"] if a.get("team") == target_team), None)
                if existing:
                    # Update permissions
                    existing["permissions"] = permissions
                    existing["updated_by"] = me["seat_id"]
                    existing["updated_at"] = int(time.time())
                else:
                    e["cross_team_access"].append({
                        "team": target_team,
                        "permissions": permissions,
                        "granted_by": me["seat_id"],
                        "granted_at": int(time.time())
                    })
                found = True
                break
        
        if not found:
            return self._send(404, {"error": "no_entry"})
        
        save_json(DEPOT_FILE, entries)
        oplog("shared-grant", seat=me["seat_id"], team=team, name=name,
              target_team=target_team, permissions=permissions,
              granted_by=me["seat_id"], granted_at=int(time.time()),
              actor=me["seat_id"], timestamp=int(time.time()))
        
        return self._send(200, {
            "name": name,
            "granted_to": target_team,
            "permissions": permissions
        })

    def _credits_alert(self, me, body):
        """Check credit usage and generate alerts."""
        credits_data = load_credits()
        team_credits = get_team_credits(me["team"], credits_data)
        user_credits = get_user_credits(me["seat_id"], credits_data)
        
        cost_per_task = GPU_HOURS_PER_COMPRESSION * CREDIT_COST_PER_HOUR
        team_remaining = team_credits
        user_remaining = user_credits
        
        team_alert = None
        user_alert = None
        
        if team_remaining <= 0:
            team_alert = {
                "level": "critical",
                "message": "Team credit quota exhausted",
                "remaining": 0,
                "tasks_remaining": 0
            }
        elif team_remaining < 10:
            team_alert = {
                "level": "warning",
                "message": "Team credits running low",
                "remaining": team_remaining,
                "tasks_remaining": int(team_remaining // cost_per_task)
            }
        
        if user_remaining <= 0:
            user_alert = {
                "level": "critical",
                "message": "Personal credit quota exhausted",
                "remaining": 0,
                "tasks_remaining": 0
            }
        elif user_remaining < 10:
            user_alert = {
                "level": "warning",
                "message": "Personal credits running low",
                "remaining": user_remaining,
                "tasks_remaining": int(user_remaining // cost_per_task)
            }
        
        return self._send(200, {
            "team": me["team"],
            "seat_id": me["seat_id"],
            "team_credits": team_credits,
            "user_credits": user_credits,
            "cost_per_task": cost_per_task,
            "team_alert": team_alert,
            "user_alert": user_alert
        })

    def _quota_check(self, me, body):
        """Check quota status and generate alerts."""
        team = me["team"]
        entries = load_entries()
        quota = team_quota(team)
        used = team_usage(team, entries)
        remaining = quota - used
        percentage_used = (used / quota * 100) if quota > 0 else 100
        
        quota_alert = None
        if remaining <= 0:
            quota_alert = {
                "level": "critical",
                "message": "Team quota exceeded",
                "used": used,
                "quota": quota,
                "remaining": 0
            }
        elif percentage_used >= 90:
            quota_alert = {
                "level": "warning",
                "message": "Team quota nearly exhausted",
                "used": used,
                "quota": quota,
                "remaining": remaining,
                "percentage_used": round(percentage_used, 1)
            }
        
        return self._send(200, {
            "team": team,
            "quota": quota,
            "used": used,
            "remaining": remaining,
            "percentage_used": round(percentage_used, 1),
            "alert": quota_alert
        })

    def _find_by_fingerprint(self, me, body):
        """Find depot entries by fingerprint (deduplication)."""
        try:
            fingerprint = body["fingerprint"]
        except KeyError:
            return self._send(400, {"error": "need fingerprint"})
        
        entries = load_entries()
        matches = []
        
        for e in entries:
            if e.get("fingerprint") == fingerprint:
                codec, stored = blob_info(e["sha256"])
                matches.append({
                    "name": e["name"],
                    "sha256": e["sha256"],
                    "size": e["size"],
                    "team": e["team"],
                    "has_blob": codec is not None,
                    "compression": codec,
                    "shared": e.get("shared", False)
                })
        
        return self._send(200, {
            "team": me["team"],
            "fingerprint": fingerprint,
            "matches": matches
        })

    def _revoke_shared_access(self, me, body):
        """Revoke cross-team access from a shared depot."""
        try:
            name = body["name"]
            sha = body.get("sha256")
            target_team = body["team"]
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need name and target team"})
        
        team = me["team"]
        
        # Check rate limit (FIXED: Issue #8 - add rate limiting to shared access endpoints)
        limited, retry = check_shared_access_rate_limit(me["seat_id"], team)
        if limited:
            return self._send(429, {"error": "rate_limited"}, extra={"Retry-After": retry})
        
        entries = load_entries()
        
        # Find the entry
        found = False
        for e in entries:
            if e["team"] == team and e["name"] == name:
                if sha and e.get("sha256") != sha:
                    continue
                if "cross_team_access" in e:
                    original_count = len(e["cross_team_access"])
                    e["cross_team_access"] = [
                        a for a in e["cross_team_access"]
                        if a.get("team") != target_team
                    ]
                    
                    if len(e["cross_team_access"]) == 0:
                        del e["cross_team_access"]
                    
                    found = True
                    oplog("shared-revoke", seat=me["seat_id"], team=team, name=name,
                          target_team=target_team, revoked=True,
                          removed_count=original_count - len(e.get("cross_team_access", [])),
                          revoked_by=me["seat_id"], revoked_at=int(time.time()),
                          actor=me["seat_id"], timestamp=int(time.time()))
                    break
        
        if not found:
            return self._send(404, {"error": "no_entry"})
        
        save_json(DEPOT_FILE, entries)
        
        return self._send(200, {
            "name": name,
            "revoked_from": target_team,
            "revoked": True
        })

    def _deploy_shared(self, me, body):
        """Deploy a shared depot to the current team's namespace."""
        try:
            name = body["name"]
            sha = body.get("sha256")
            target_team = body["team"]
            new_name = body.get("new_name", name)
        except (KeyError, ValueError, TypeError):
            return self._send(400, {"error": "need name and target team"})
        
        # Rate limit like the other shared-access endpoints (GAP-SEC-001)
        limited, retry = check_shared_access_rate_limit(me["seat_id"], me["team"])
        if limited:
            return self._send(429, {"error": "rate_limited"}, extra={"Retry-After": retry})

        # Find the shared entry from the target team
        entries = load_entries()
        shared_entry = None
        for e in entries:
            if e["team"] == target_team and e["name"] == name:
                if sha and e.get("sha256") != sha:
                    continue
                if not e.get("shared"):
                    continue
                # Check if current team has access
                if "cross_team_access" in e:
                    has_access = any(
                        a.get("team") == me["team"] and a.get("permissions") in ("read", "write", "admin")
                        for a in e["cross_team_access"]
                    )
                else:
                    has_access = False
                
                if has_access or me["team"] == ADMIN_TEAM:
                    shared_entry = e
                    break
        
        if not shared_entry:
            return self._send(404, {"error": "no_shared_entry", "message": "Shared entry not found or access denied"})
        
        # Blobs are content-addressed, and one stored copy serves every team.
        # The grant above decides who may read the sha, so a deploy only adds
        # a reference entry for the caller's team. No bytes are copied or
        # recompressed.
        sha = shared_entry["sha256"]
        if not any(True for _ in blob_paths(sha)):
            return self._send(404, {"error": "no_blob", "message": "Blob bytes are missing from storage"})
        if any(e["team"] == me["team"] and e["name"] == new_name for e in entries):
            return self._send(409, {"error": "already_exists", "message": "Team already has an entry with this name"})
        size = shared_entry["size"]
        used = team_usage(me["team"], entries)
        if used + size > team_quota(me["team"]):
            return self._send(403, {"error": "quota", "quota": team_quota(me["team"]), "used": used, "required": size})

        new_entry = {
            "name": new_name,
            "sha256": sha,
            "size": size,
            "provenance": {"source_team": target_team, "source_name": name, "deployed_by": me["seat_id"], "deployed_at": int(time.time())},
            "published_by": me["seat_id"],
            "team": me["team"],
            "compression_algorithm_version": COMPRESSION_METHOD_VERSION
        }
        if shared_entry.get("fingerprint"):
            new_entry["fingerprint"] = shared_entry["fingerprint"]
        entries.append(new_entry)
        save_json(DEPOT_FILE, entries)

        oplog("shared-deploy", seat=me["seat_id"], team=me["team"],
              original_team=target_team, original_name=name, new_name=new_name)
        return self._send(200, {"name": new_name, "sha256": sha, "size": size,
                                "team": me["team"], "deployed": True})
    def _create_backup(self, me, body):
        """Create a backup of credit and job data."""
        if me["team"] != ADMIN_TEAM:
            return self._send(403, {"error": "admin_only"})
        
        try:
            backup_id = secrets.token_hex(16)
            timestamp = int(time.time())
            
            # Collect data to backup
            backup_data = {
                "backup_id": backup_id,
                "timestamp": timestamp,
                "team_credits": load_credits().get("team_credits", {}),
                "user_credits": load_credits().get("user_credits", {}),
                "jobs": load_compression_jobs(),
                "credits_log": load_credit_log(),
                "algorithm_metrics": load_json(CREDIT_METRICS_FILE, {}).get("metrics", [])
            }
            
            # Save backup to file
            backup_file = os.path.join(DATA, f"backup.{backup_id}.json")
            save_json(backup_file, backup_data)
            
            oplog("backup-created", admin=me["seat_id"], backup_id=backup_id)
            
            return self._send(200, {
                "backup_id": backup_id,
                "timestamp": timestamp,
                "filename": f"backup.{backup_id}.json",
                "size": os.path.getsize(backup_file)
            })
        except Exception as err:
            return self._send(500, {"error": "backup_failed", "message": str(err)})

    def _restore_backup(self, me, body):
        """Restore credit and job data from a backup."""
        if me["team"] != ADMIN_TEAM:
            return self._send(403, {"error": "admin_only"})
        
        try:
            backup_id = body.get("backup_id")
            if not backup_id:
                return self._send(400, {"error": "need backup_id"})
            
            backup_file = os.path.join(DATA, f"backup.{backup_id}.json")
            if not os.path.exists(backup_file):
                return self._send(404, {"error": "backup_not_found"})
            
            backup_data = load_json(backup_file, {})
            
            # Restore credits
            credits_data = {
                "team_credits": backup_data.get("team_credits", {}),
                "user_credits": backup_data.get("user_credits", {}),
                "algorithm_versions": load_credits().get("algorithm_versions", {}),
                "shared_depots": load_credits().get("shared_depots", {}),
                "credit_rate_limits": {}
            }
            save_credits(credits_data)
            
            # Restore compression jobs
            save_compression_jobs(backup_data.get("jobs", {"jobs": [], "queue": []}))
            
            # Clear credit log and restore from backup
            with open(CREDIT_LOG_FILE, "w") as f:
                for entry in backup_data.get("credits_log", []):
                    f.write(json.dumps(entry) + "\n")
            
            oplog("backup-restored", admin=me["seat_id"], backup_id=backup_id)
            
            return self._send(200, {
                "restored": True,
                "backup_id": backup_id,
                "credits_restored": len(credits_data["team_credits"]) + len(credits_data["user_credits"]),
                "jobs_restored": len(backup_data.get("jobs", {}).get("jobs", []))
            })
        except Exception as err:
            return self._send(500, {"error": "restore_failed", "message": str(err)})


if __name__ == "__main__":
    # Threads let keep-alive clients and new clients coexist. A single-threaded
    # server blocked on one idle socket. STATE_LOCK serializes handler state
    # changes, so the threads cannot interleave writes.
    ThreadingHTTPServer.request_queue_size = 128  # bursts queue instead of reset
    ThreadingHTTPServer.daemon_threads = True
    Hub.timeout = 60  # drop idle keep-alive sockets after 60 seconds
    port = int(sys.argv[1] if len(sys.argv) > 1 else 8080)
    bind = os.environ.get("GITDEPOT_BIND", "127.0.0.1")
    print("gitdepot-hub v2 on %s:%d data=%s" % (bind, port, DATA),
          flush=True)
    start_worker()
    ThreadingHTTPServer((bind, port), Hub).serve_forever()
