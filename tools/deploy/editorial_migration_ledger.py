"""Verify exact reviewed Prisma migration bytes and successful ledger rows."""

import argparse
import hashlib
import json
from pathlib import Path
import sys

MIGRATION_ROOT = Path(__file__).resolve().parents[2] / (
    "libraries/nestjs-libraries/src/database/prisma/migrations"
)
PM62 = "20261212120000_editorial_real_test_image_binding"
# SHA-256 of sorted migration_name<TAB>migration.sql SHA-256<LF> records.
# A release must extend the pins without modifying any applied file.
SOURCE_PINS = {
    44: "8c235773708ea06fc9b73e4319d3d87def87fbf9dbe3e4f6be4458ff3a5f4312",
    61: "080eff883eb52920427bc0fa91d00749c9dce9f754a134accfaa5fcf71c55d89",
    62: "4b118bdfa274818202709da2126d673e80b9110e103a9eb54e350dfe5c3cbfad",
}
LEDGER_JSON = """(SELECT COALESCE(json_agg(json_build_object(
       'name', migration_name,
       'checksum', checksum,
       'finished', finished_at IS NOT NULL,
       'rolled_back', rolled_back_at IS NOT NULL
   ) ORDER BY started_at), '[]'::json)
   FROM public."_prisma_migrations")"""


class Refused(Exception):
    """A redacted validation failure."""


def verify_ledger(rows, root=MIGRATION_ROOT, *, exact=None):
    try:
        expected = {
            path.parent.name: hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(root.glob("*/migration.sql"))
        }
    except OSError as exc:
        raise Refused("unable to read reviewed local migration files") from exc
    manifest = "".join(f"{name}\t{digest}\n" for name, digest in expected.items())
    if (hashlib.sha256(manifest.encode("utf-8")).hexdigest() != SOURCE_PINS.get(len(expected))
            or (exact is None and len(expected) not in (61, 62))):
        raise Refused("local migration checkout does not match a reviewed source manifest")

    if (not isinstance(rows, list) or len(rows) not in (44, *range(51, 63))
            or (exact is not None and (len(rows) != exact or len(expected) != exact))):
        raise Refused("unexpected Prisma migration ledger size")
    names = [row.get("name") for row in rows if isinstance(row, dict)]
    if len(names) != len(rows) or any(not isinstance(name, str) for name in names):
        raise Refused("malformed Prisma ledger names")
    if len(set(names)) != len(names):
        raise Refused("duplicate Prisma ledger names")
    if set(names) != set(list(expected)[:len(rows)]):
        raise Refused("installed Prisma migrations do not match the local baseline")
    if any(row.get("finished") is not True or row.get("rolled_back") is not False for row in rows):
        raise Refused("Prisma migration is not successfully completed")
    mismatched = [row["name"] for row in rows if row.get("checksum") != expected[row["name"]]]
    if mismatched:
        raise Refused("Prisma migration checksum mismatch: " + ", ".join(mismatched[:4]))
    return {
        "status": "MATCHED",
        "applied_count": len(rows),
        "source_file_count": len(expected),
        "scope": "migration_names_and_sha256_only",
        "live_schema_or_data_verified": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--query", action="store_true", help="print the fixed read-only ledger query")
    mode.add_argument("--exact", type=int, choices=SOURCE_PINS, help="verify a ledger JSON array from stdin")
    parser.add_argument("--root", type=Path, default=MIGRATION_ROOT)
    args = parser.parse_args()
    if args.query:
        print(f"SELECT {LEDGER_JSON};")
        return 0
    try:
        result = verify_ledger(json.load(sys.stdin), args.root, exact=args.exact)
    except (ValueError, Refused) as exc:
        print("EDITORIAL_MIGRATION_LEDGER_BLOCKED: " +
              (str(exc) if isinstance(exc, Refused) else "invalid ledger JSON"), file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
