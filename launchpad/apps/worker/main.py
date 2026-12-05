"""Launchpad worker: takes jobs off a Redis queue.

For each new post it writes the post into the cached home timeline of every
follower who has one (bounded), counts the post's tags, and makes a thumbnail
of an attached PNG. Standard library only: the Postgres, Redis and S3 clients
below are the few dozen lines of each protocol this worker needs.
"""

import base64
import hashlib
import hmac
import http.client
import json
import os
import signal
import socket
import struct
import sys
import time
import zlib
from datetime import datetime, timezone
from urllib.parse import quote, unquote, urlparse

WORKER = f"worker@{socket.gethostname()}"
QUEUE = "queue:posts"
PROCESSING = "queue:posts:processing"
MAX_FANOUT = 5000  # followers written per post
MAX_TIMELINE = 800  # posts kept per cached timeline
THUMB_WIDTH = 480
MAX_THUMB_PIXELS = 4_000_000


def log(message: str) -> None:
    print(message, flush=True)


# ---------------------------------------------------------------- Postgres


class PostgresError(Exception):
    pass


class Postgres:
    """Simple-query protocol with cleartext, MD5 or SCRAM-SHA-256 sign-in."""

    def __init__(self, url: str) -> None:
        parsed = urlparse(url)
        self.user = unquote(parsed.username or "postgres")
        self.password = unquote(parsed.password or "")
        self.database = unquote(parsed.path.lstrip("/") or self.user)
        self.sock = socket.create_connection((parsed.hostname, parsed.port or 5432), timeout=15)
        self.buffer = b""
        body = struct.pack("!I", 196608)
        for key, value in (("user", self.user), ("database", self.database), ("application_name", "launchpad-worker")):
            body += key.encode() + b"\0" + value.encode() + b"\0"
        body += b"\0"
        self.sock.sendall(struct.pack("!I", len(body) + 4) + body)
        self._authenticate()

    def _send(self, kind: bytes, body: bytes) -> None:
        self.sock.sendall(kind + struct.pack("!I", len(body) + 4) + body)

    def _read_exact(self, count: int) -> bytes:
        while len(self.buffer) < count:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("postgres closed the connection")
            self.buffer += chunk
        data, self.buffer = self.buffer[:count], self.buffer[count:]
        return data

    def _message(self) -> tuple[bytes, bytes]:
        header = self._read_exact(5)
        return header[:1], self._read_exact(struct.unpack("!I", header[1:])[0] - 4)

    @staticmethod
    def _error(body: bytes) -> str:
        fields = dict((part[:1], part[1:].decode("utf-8", "replace")) for part in body.split(b"\0") if part)
        return fields.get(b"M", "unknown error")

    def _authenticate(self) -> None:
        nonce = base64.b64encode(os.urandom(18)).decode()
        first_bare = f"n=,r={nonce}"
        server_signature = b""
        while True:
            kind, body = self._message()
            if kind == b"E":
                raise PostgresError(self._error(body))
            if kind == b"Z":
                return
            if kind != b"R":
                continue  # ParameterStatus, BackendKeyData, notices
            code = struct.unpack("!I", body[:4])[0]
            if code == 0:
                continue
            if code == 3:
                self._send(b"p", self.password.encode() + b"\0")
            elif code == 5:
                inner = hashlib.md5(self.password.encode() + self.user.encode()).hexdigest()
                self._send(b"p", b"md5" + hashlib.md5(inner.encode() + body[4:8]).hexdigest().encode() + b"\0")
            elif code == 10:
                if b"SCRAM-SHA-256" not in body[4:].split(b"\0"):
                    raise PostgresError("server offers no SASL mechanism this client speaks")
                initial = ("n,," + first_bare).encode()
                self._send(b"p", b"SCRAM-SHA-256\0" + struct.pack("!I", len(initial)) + initial)
            elif code == 11:
                server_first = body[4:].decode()
                parts = dict(item.split("=", 1) for item in server_first.split(","))
                if not parts["r"].startswith(nonce):
                    raise PostgresError("SCRAM nonce mismatch")
                salted = hashlib.pbkdf2_hmac("sha256", self.password.encode(), base64.b64decode(parts["s"]), int(parts["i"]))
                client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
                without_proof = f"c=biws,r={parts['r']}"
                auth_message = f"{first_bare},{server_first},{without_proof}".encode()
                signature = hmac.new(hashlib.sha256(client_key).digest(), auth_message, hashlib.sha256).digest()
                proof = bytes(a ^ b for a, b in zip(client_key, signature))
                server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
                server_signature = hmac.new(server_key, auth_message, hashlib.sha256).digest()
                self._send(b"p", f"{without_proof},p={base64.b64encode(proof).decode()}".encode())
            elif code == 12:
                final = dict(item.split("=", 1) for item in body[4:].decode().split(","))
                if base64.b64decode(final.get("v", "")) != server_signature:
                    raise PostgresError("SCRAM server signature mismatch")
            else:
                raise PostgresError(f"unsupported authentication request {code}")

    def query(self, sql: str) -> list[tuple]:
        """Runs one statement and returns its rows as tuples of text (None for null)."""
        self._send(b"Q", sql.encode() + b"\0")
        rows: list[tuple] = []
        error = None
        while True:
            kind, body = self._message()
            if kind == b"D":
                count = struct.unpack("!H", body[:2])[0]
                offset, row = 2, []
                for _ in range(count):
                    length = struct.unpack("!i", body[offset : offset + 4])[0]
                    offset += 4
                    if length < 0:
                        row.append(None)
                    else:
                        row.append(body[offset : offset + length].decode())
                        offset += length
                rows.append(tuple(row))
            elif kind == b"E":
                error = self._error(body)
            elif kind == b"Z":
                if error:
                    raise PostgresError(error)
                return rows


# ---------------------------------------------------------------- Redis


class RedisError(Exception):
    pass


class Redis:
    """RESP2 over one socket."""

    def __init__(self, url: str) -> None:
        parsed = urlparse(url)
        self.sock = socket.create_connection((parsed.hostname, parsed.port or 6379), timeout=30)
        self.file = self.sock.makefile("rb")
        if parsed.password:
            if parsed.username and parsed.username != "default":
                self.call("AUTH", unquote(parsed.username), unquote(parsed.password))
            else:
                self.call("AUTH", unquote(parsed.password))
        database = parsed.path.lstrip("/")
        if database.isdigit() and database != "0":
            self.call("SELECT", database)

    @staticmethod
    def _encode(args: tuple) -> bytes:
        out = [b"*%d\r\n" % len(args)]
        for arg in args:
            data = arg if isinstance(arg, bytes) else str(arg).encode()
            out.append(b"$%d\r\n%s\r\n" % (len(data), data))
        return b"".join(out)

    def _reply(self):
        line = self.file.readline()
        if not line:
            raise ConnectionError("redis closed the connection")
        kind, rest = line[:1], line[1:-2]
        if kind == b"+":
            return rest.decode()
        if kind == b"-":
            return RedisError(rest.decode())
        if kind == b":":
            return int(rest)
        if kind == b"$":
            length = int(rest)
            if length < 0:
                return None
            data = self.file.read(length + 2)[:-2]
            return data.decode("utf-8", "replace")
        if kind == b"*":
            length = int(rest)
            return None if length < 0 else [self._reply() for _ in range(length)]
        raise RedisError(f"unexpected reply {line!r}")

    def call(self, *args):
        self.sock.sendall(self._encode(args))
        reply = self._reply()
        if isinstance(reply, RedisError):
            raise reply
        return reply

    def pipeline(self, commands: list[tuple]) -> list:
        """Sends every command, then reads every reply: one round trip."""
        if not commands:
            return []
        self.sock.sendall(b"".join(self._encode(command) for command in commands))
        replies = [self._reply() for _ in commands]
        for reply in replies:
            if isinstance(reply, RedisError):
                raise reply
        return replies


# ---------------------------------------------------------------- S3


class Bucket:
    """GET and PUT with AWS Signature Version 4, path-style addressing."""

    def __init__(self) -> None:
        self.name = os.environ.get("BUCKET_NAME", "")
        self.endpoint = urlparse(os.environ.get("BUCKET_ENDPOINT", ""))
        self.region = os.environ.get("BUCKET_REGION") or "auto"
        self.access_key = os.environ.get("BUCKET_ACCESS_KEY_ID", "")
        self.secret_key = os.environ.get("BUCKET_SECRET_ACCESS_KEY", "")

    @property
    def configured(self) -> bool:
        return bool(self.name and self.endpoint.hostname and self.access_key)

    def _request(self, method: str, key: str, body: bytes = b"", content_type: str = "") -> tuple[int, bytes]:
        path = "/" + quote(f"{self.name}/{key}", safe="/-_.~")
        now = datetime.now(timezone.utc)
        stamp, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
        payload = hashlib.sha256(body).hexdigest()
        headers = {"host": self.endpoint.netloc, "x-amz-content-sha256": payload, "x-amz-date": stamp}
        if content_type:
            headers["content-type"] = content_type
        signed = ";".join(sorted(headers))
        canonical = "\n".join([method, path, "", "".join(f"{name}:{headers[name]}\n" for name in sorted(headers)), signed, payload])
        scope = f"{day}/{self.region}/s3/aws4_request"
        to_sign = "\n".join(["AWS4-HMAC-SHA256", stamp, scope, hashlib.sha256(canonical.encode()).hexdigest()])
        key_bytes = ("AWS4" + self.secret_key).encode()
        for part in (day, self.region, "s3", "aws4_request"):
            key_bytes = hmac.new(key_bytes, part.encode(), hashlib.sha256).digest()
        signature = hmac.new(key_bytes, to_sign.encode(), hashlib.sha256).hexdigest()
        headers["authorization"] = f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, SignedHeaders={signed}, Signature={signature}"
        connection_class = http.client.HTTPSConnection if self.endpoint.scheme == "https" else http.client.HTTPConnection
        connection = connection_class(self.endpoint.netloc, timeout=20)
        try:
            connection.request(method, path, body=body or None, headers=headers)
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    def get(self, key: str) -> bytes:
        status, data = self._request("GET", key)
        if status != 200:
            raise RuntimeError(f"GET {key}: HTTP {status}")
        return data

    def put(self, key: str, data: bytes, content_type: str) -> None:
        status, body = self._request("PUT", key, data, content_type)
        if status not in (200, 201, 204):
            raise RuntimeError(f"PUT {key}: HTTP {status} {body[:200]!r}")


# ---------------------------------------------------------------- PNG thumbnails

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


def png_decode(data: bytes) -> tuple[int, int, int, bytearray]:
    """Decodes an 8-bit, non-interlaced PNG to (width, height, channels, RGB or RGBA bytes)."""
    if data[:8] != PNG_SIGNATURE:
        raise ValueError("not a PNG")
    offset, idat, palette, header = 8, [], b"", None
    while offset + 8 <= len(data):
        length, kind = struct.unpack("!I4s", data[offset : offset + 8])
        chunk = data[offset + 8 : offset + 8 + length]
        if kind == b"IHDR":
            header = struct.unpack("!IIBBBBB", chunk)
        elif kind == b"PLTE":
            palette = chunk
        elif kind == b"IDAT":
            idat.append(chunk)
        elif kind == b"IEND":
            break
        offset += 12 + length
    if header is None:
        raise ValueError("PNG without a header")
    width, height, depth, color, _, _, interlace = header
    if depth != 8 or interlace != 0 or color not in CHANNELS:
        raise ValueError(f"unsupported PNG (bit depth {depth}, colour type {color}, interlace {interlace})")
    if width * height > MAX_THUMB_PIXELS:
        raise ValueError(f"too large to thumbnail here ({width}x{height})")
    bpp = CHANNELS[color]
    stride = width * bpp
    raw = zlib.decompress(b"".join(idat))
    pixels = bytearray(stride * height)
    previous = bytearray(stride)
    position = 0
    for row in range(height):
        kind = raw[position]
        line = bytearray(raw[position + 1 : position + 1 + stride])
        position += 1 + stride
        if kind == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 255
        elif kind == 2:
            for i in range(stride):
                line[i] = (line[i] + previous[i]) & 255
        elif kind == 3:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + previous[i]) >> 1)) & 255
        elif kind == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = previous[i]
                c = previous[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        pixels[row * stride : (row + 1) * stride] = line
        previous = line
    # Normalise to RGB or RGBA.
    if color == 2 or color == 6:
        return width, height, bpp, pixels
    if color == 3:
        out = bytearray(width * height * 3)
        for i, index in enumerate(pixels):
            out[i * 3 : i * 3 + 3] = palette[index * 3 : index * 3 + 3]
        return width, height, 3, out
    if color == 0:
        out = bytearray(width * height * 3)
        out[0::3] = pixels
        out[1::3] = pixels
        out[2::3] = pixels
        return width, height, 3, out
    out = bytearray(width * height * 4)  # grey + alpha
    out[0::4] = pixels[0::2]
    out[1::4] = pixels[0::2]
    out[2::4] = pixels[0::2]
    out[3::4] = pixels[1::2]
    return width, height, 4, out


def png_encode(width: int, height: int, channels: int, pixels: bytes) -> bytes:
    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack("!I", len(body)) + kind + body + struct.pack("!I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    stride = width * channels
    raw = b"".join(b"\0" + bytes(pixels[row * stride : (row + 1) * stride]) for row in range(height))
    header = struct.pack("!IIBBBBB", width, height, 8, 6 if channels == 4 else 2, 0, 0, 0)
    return PNG_SIGNATURE + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")


def thumbnail(data: bytes, target_width: int = THUMB_WIDTH) -> tuple[bytes, int, int, int, int]:
    """Returns (png bytes, width, height, source width, source height): a box-sampled copy at most target_width wide."""
    width, height, channels, pixels = png_decode(data)
    out_width = min(width, target_width)
    out_height = max(1, round(height * out_width / width))
    out = bytearray(out_width * out_height * channels)
    stride = width * channels
    for y in range(out_height):
        # Average up to 2x2 samples spread across each source block.
        y0 = y * height // out_height
        y1 = min(height - 1, max(y0, ((y + 1) * height // out_height) - 1))
        for x in range(out_width):
            x0 = x * width // out_width
            x1 = min(width - 1, max(x0, ((x + 1) * width // out_width) - 1))
            a, b, c, d = y0 * stride + x0 * channels, y0 * stride + x1 * channels, y1 * stride + x0 * channels, y1 * stride + x1 * channels
            base = (y * out_width + x) * channels
            for k in range(channels):
                out[base + k] = (pixels[a + k] + pixels[b + k] + pixels[c + k] + pixels[d + k] + 2) >> 2
    return png_encode(out_width, out_height, channels, out), out_width, out_height, width, height


# ---------------------------------------------------------------- jobs

# Writes a post into a timeline only where one is cached: a reader without a
# cached timeline gets theirs built from Postgres on their next visit.
FANOUT_SCRIPT = """
local written = 0
for i, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 1 then
    redis.call('ZADD', key, ARGV[1], ARGV[1])
    redis.call('ZREMRANGEBYRANK', key, 0, -(tonumber(ARGV[2]) + 1))
    written = written + 1
  end
end
return written
"""


class Worker:
    def __init__(self) -> None:
        self.redis = Redis(os.environ["REDIS_URL"])
        self.db = Postgres(os.environ["DATABASE_URL"])
        self.bucket = Bucket()
        self.processed = 0

    def heartbeat(self) -> None:
        self.redis.call("SET", "worker:heartbeat", f"{datetime.now(timezone.utc).isoformat(timespec='seconds')} {WORKER}", "EX", 30)

    def fan_out(self, post_id: int, author: int) -> tuple[int, int]:
        rows = self.db.query(f"select follower_id from follows where followee_id = {int(author)} order by created_at desc limit {MAX_FANOUT}")
        keys = [f"tl:{row[0]}" for row in rows]
        written = 0
        for start in range(0, len(keys), 500):
            batch = keys[start : start + 500]
            written += int(self.redis.call("EVAL", FANOUT_SCRIPT, len(batch), *batch, post_id, MAX_TIMELINE))
        return len(keys), written

    def count_tags(self, tags: list[str]) -> None:
        hour = datetime.now(timezone.utc).strftime("%Y%m%d%H")
        commands: list[tuple] = []
        for tag in tags[:10]:
            commands.append(("ZINCRBY", "tags:live", 1, tag))
            commands.append(("HINCRBY", f"tags:hour:{hour}", tag, 1))
        if commands:
            commands.append(("EXPIRE", f"tags:hour:{hour}", 60 * 60 * 48))
            self.redis.pipeline(commands)

    def process_media(self, key: str) -> str:
        if not self.bucket.configured:
            return "no bucket"
        data = self.bucket.get(key)
        facts = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "checked_by": WORKER}
        outcome = ""
        if key.endswith(".png"):
            try:
                started = time.monotonic()
                thumb, width, height, source_width, source_height = thumbnail(data)
                self.bucket.put(f"thumbs/{key}.png", thumb, "image/png")
                facts.update({"thumb": f"thumbs/{key}.png", "thumb_width": width, "thumb_height": height, "thumb_bytes": len(thumb), "width": source_width, "height": source_height})
                outcome = f"thumbnail {width}x{height} from {source_width}x{source_height} in {int((time.monotonic() - started) * 1000)} ms"
            except ValueError as error:
                facts["thumb"] = f"none: {error}"
                outcome = f"no thumbnail ({error})"
        else:
            # Decoding JPEG, GIF or WebP takes a library; the original is served instead.
            facts["thumb"] = "none: only PNG is decoded without dependencies"
            outcome = "metadata recorded, original served"
        flat: list = []
        for name, value in facts.items():
            flat += [name, value]
        self.redis.call("HSET", f"media:{key}", *flat)
        self.redis.call("INCR", "worker:media:processed")
        return outcome

    def handle(self, job: dict) -> str:
        kind = job.get("type")
        notes = []
        if kind == "post":
            post_id, author = int(job["id"]), int(job["user_id"])
            if job.get("reply_to") is None:
                followers, written = self.fan_out(post_id, author)
                self.redis.call("INCRBY", "worker:timelines:written", written)
                notes.append(f"{written} of {followers} follower timelines")
            else:
                notes.append("reply, no fan-out")
            tags = [str(tag) for tag in job.get("tags") or []]
            self.count_tags(tags)
            if tags:
                notes.append("tags " + " ".join("#" + tag for tag in tags[:10]))
            if job.get("media_key"):
                notes.append(self.process_media(str(job["media_key"])))
            return f"post {post_id} by user {author}: " + "; ".join(notes)
        if kind == "avatar":
            return f"avatar for user {int(job['user_id'])}: {self.process_media(str(job['media_key']))}"
        raise ValueError(f"unknown job type {kind!r}")

    def run(self) -> None:
        # Jobs a previous run took and did not finish go back on the queue.
        while self.redis.call("RPOPLPUSH", PROCESSING, QUEUE):
            pass
        self.heartbeat()
        log(f"{WORKER} waiting on {QUEUE}; bucket {self.bucket.name or 'none'}")
        while True:
            raw = self.redis.call("BRPOPLPUSH", QUEUE, PROCESSING, 5)
            self.heartbeat()
            if raw is None:
                continue
            started = time.monotonic()
            try:
                job = json.loads(raw)
                summary = self.handle(job)
                waited = max(0, int(time.time() * 1000) - int(job.get("at", 0))) if job.get("at") else 0
                self.redis.pipeline([("INCR", "worker:jobs:processed"), ("LPUSH", "worker:recent", f"{datetime.now(timezone.utc).isoformat(timespec='seconds')} {summary}"), ("LTRIM", "worker:recent", 0, 49)])
                log(f"done {summary} ({int((time.monotonic() - started) * 1000)} ms, queued {waited} ms)")
            except (ConnectionError, OSError):
                raise  # the job stays on the processing list for the next run
            except Exception as error:  # a bad job must not stop the queue
                self.redis.call("INCR", "worker:jobs:failed")
                log(f"failed job {raw[:200]}: {type(error).__name__}: {error}")
                if isinstance(error, PostgresError):
                    self.db = Postgres(os.environ["DATABASE_URL"])
            self.redis.call("LREM", PROCESSING, 1, raw)


def main() -> None:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    delay = 1
    while True:
        try:
            Worker().run()
        except (ConnectionError, OSError, PostgresError, RedisError) as error:
            log(f"{WORKER} lost a connection ({type(error).__name__}: {error}); reconnecting in {delay}s")
            time.sleep(delay)
            delay = min(delay * 2, 15)


if __name__ == "__main__":
    main()
