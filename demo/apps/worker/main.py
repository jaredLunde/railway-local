"""Queue worker: takes note ids off the Redis list and marks them processed."""

import os
import signal
import socket
import sys
from datetime import datetime, timezone

import psycopg
import redis

WORKER = f"worker@{socket.gethostname()}"
JOURNAL = os.path.join(os.environ.get("RAILWAY_VOLUME_MOUNT_PATH", "/data"), "journal.log")


def main() -> None:
    queue = redis.Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
    db = psycopg.connect(os.environ["DATABASE_URL"], autocommit=True)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    print(f"{WORKER} waiting for jobs; journal at {JOURNAL}", flush=True)

    while True:
        job = queue.blpop(["jobs"], timeout=5)
        if job is None:
            continue
        note_id = int(job[1])
        db.execute(
            "update notes set processed_at = now(), processed_by = %s where id = %s",
            (WORKER, note_id),
        )
        # The journal lives on the service's volume, so it survives restarts.
        with open(JOURNAL, "a", encoding="utf-8") as journal:
            journal.write(f"{datetime.now(timezone.utc).isoformat()} processed note {note_id}\n")
        print(f"processed note {note_id}", flush=True)


if __name__ == "__main__":
    main()
