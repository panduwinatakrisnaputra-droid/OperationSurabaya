"""Driver sementara: jalankan uvicorn lalu harness, hentikan server setelah selesai."""
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

LOG = Path("scripts/loadtest/_uvicorn.log")


def main() -> int:
    log_file = LOG.open("w", encoding="utf-8")
    server = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", "8000"],
        stdout=log_file,
        stderr=subprocess.STDOUT,
    )
    try:
        ready = False
        for _ in range(90):
            if server.poll() is not None:
                break
            try:
                urllib.request.urlopen("http://127.0.0.1:8000/health", timeout=2).read()
                ready = True
                break
            except Exception:
                time.sleep(1)
        if not ready:
            print("Server gagal start. Log terakhir:")
            print(LOG.read_text(encoding="utf-8", errors="replace")[-4000:])
            return 1
        print("Server siap di http://127.0.0.1:8000")
        return subprocess.call(
            [sys.executable, "scripts/loadtest/loadtest.py", *sys.argv[1:]]
        )
    finally:
        server.terminate()
        try:
            server.wait(timeout=15)
        except subprocess.TimeoutExpired:
            server.kill()
        log_file.close()


if __name__ == "__main__":
    sys.exit(main())
