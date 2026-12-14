"""Launch the bundled JavaScript without downloading packages at runtime."""

import os
from pathlib import Path
from shutil import which
import sys


def main():
    node = which("node")
    if not node:
        raise SystemExit("Install Node.js 22+ and make node available on PATH.")
    entry = Path(__file__).resolve().parent / "src" / "cli.js"
    os.execv(node, [node, str(entry), *sys.argv[1:]])


if __name__ == "__main__":
    main()
