#!/usr/bin/env python3
"""Extract ci-out/coverage-kept/{node,java,python}/<file> from a sonarqube job artifact archive (ci/scan-sonar.sh).

    extract_kept_coverage.py <artifacts.zip> <dest-dir>

Only plain files directly under the three runtime directories are written, under their base names, so a crafted
archive cannot write outside <dest-dir>. Exit 0 with the number of files extracted (also 0 files), 1 on a bad archive.
"""

import re
import sys
import zipfile
from pathlib import Path

MEMBER = re.compile(r"^ci-out/coverage-kept/(node|java|python)/([A-Za-z0-9._-]+)$")
MAX_BYTES = 20 * 1024 * 1024  # per file; coverage reports are text and far smaller


def main(archive: str, dest: str) -> int:
    try:
        zf = zipfile.ZipFile(archive)
    except (zipfile.BadZipFile, OSError) as error:
        print(f"kept coverage: unreadable archive ({error})", file=sys.stderr)
        return 1
    count = 0
    with zf:
        for info in zf.infolist():
            match = MEMBER.match(info.filename)
            if match is None or info.is_dir() or info.file_size > MAX_BYTES or match.group(2) in (".", ".."):
                continue
            target = Path(dest) / match.group(1) / match.group(2)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(zf.read(info))
            count += 1
    print(f"kept coverage: {count} file(s) from the last successful pipeline")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    sys.exit(main(sys.argv[1], sys.argv[2]))
