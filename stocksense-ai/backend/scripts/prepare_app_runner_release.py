"""Validate a public read-only release without accessing AWS or secret values."""
import argparse
import copy
import json
from pathlib import Path
import re
import sys


PUBLIC_FLAGS = {
    "READ_ONLY_MODE": "true",
    "DEMO_MODE": "false",
    "MOOMOO_ENABLED": "false",
    "MOOMOO_TRADE_ENABLED": "false",
    "MOOMOO_TRD_ENV": "SIMULATE",
    "CLICKHOUSE_ENABLED": "false",
}


def validate_source(source: dict) -> None:
    if source.get("AutoDeploymentsEnabled") is not False:
        raise ValueError("AutoDeploymentsEnabled must be false to preserve the release gate")
    repository = source.get("ImageRepository", {})
    if repository.get("ImageRepositoryType") != "ECR":
        raise ValueError("The public release must use a private ECR image")
    config = repository.get("ImageConfiguration", {})
    variables = config.get("RuntimeEnvironmentVariables", {})
    secrets = config.get("RuntimeEnvironmentSecrets", {})
    for key in secrets:
        if key.upper() in PUBLIC_FLAGS:
            raise ValueError(f"Public flag {key.upper()} must not have a secret override")
    for key in variables:
        if key.upper() in PUBLIC_FLAGS and key not in PUBLIC_FLAGS:
            raise ValueError(f"Public flag {key.upper()} has a case-insensitive override")
    for key, required in PUBLIC_FLAGS.items():
        if variables.get(key) != required:
            raise ValueError(f"Public release requires {key}={required}")


def prepare_source(source: dict, image: str) -> dict:
    validate_source(source)
    if not re.fullmatch(r"[^\s@]+@sha256:[0-9a-f]{64}", image):
        raise ValueError("Release image must use an immutable sha256 digest")
    prepared = copy.deepcopy(source)
    prepared["ImageRepository"]["ImageIdentifier"] = image
    return prepared


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path, nargs="?")
    parser.add_argument("image", nargs="?")
    args = parser.parse_args(argv)
    if bool(args.output) != bool(args.image):
        parser.error("output and image must be supplied together")
    try:
        source = json.loads(args.source.read_text())
        if args.output:
            prepared = prepare_source(source, args.image)
            args.output.write_text(json.dumps(prepared))
        else:
            validate_source(source)
    except ValueError as error:
        print(f"Release refused: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
