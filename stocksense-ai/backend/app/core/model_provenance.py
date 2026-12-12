"""Objective identity and training source for a saved model artefact.

The direction model that shipped as ``xgb_NVDA.json`` was fitted on the
synthetic ``_make_demo_df`` frame, and nothing recorded alongside it said so —
every downstream surface described it as a real trained model. These helpers
make an artefact self-describing: a content hash pins *which* bytes produced a
result, and the sidecar written at training time records *what data* those bytes
were fitted on.
"""
from __future__ import annotations

import hashlib
import json
import logging
from datetime import datetime, timezone
from pathlib import Path

logger = logging.getLogger(__name__)

SIDECAR_SUFFIX = ".provenance.json"


def sidecar_path(artifact: Path | str) -> Path:
    artifact = Path(artifact)
    return artifact.with_name(f"{artifact.stem}{SIDECAR_SUFFIX}")


def _num_features(artifact: Path) -> int:
    """Read the trained feature width straight from the booster JSON.

    XGBoost JSON exports are plain text, so the width is checkable without
    deserialising anything executable.
    """
    try:
        payload = json.loads(artifact.read_text())
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return 0
    try:
        return int(payload["learner"]["learner_model_param"]["num_feature"])
    except (KeyError, TypeError, ValueError):
        return 0


def artifact_provenance(artifact: Path | str) -> dict:
    artifact = Path(artifact)
    if not artifact.exists():
        return {"model_sha256": "", "model_n_features": 0, "model_source": "missing"}

    sha = hashlib.sha256(artifact.read_bytes()).hexdigest()
    prov = {"model_sha256": sha, "model_n_features": _num_features(artifact), "model_source": "unknown"}

    sidecar = sidecar_path(artifact)
    if not sidecar.exists():
        return prov
    try:
        recorded = json.loads(sidecar.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("Unreadable provenance sidecar for %s: %s", artifact.name, exc)
        return prov

    if recorded.get("sha256") != sha:
        prov["model_source"] = "provenance-stale"
        return prov

    prov["model_source"] = str(recorded.get("data_source") or "unknown")
    return prov


def write_provenance(
    artifact: Path | str,
    *,
    data_source: str,
    rows: int,
    n_features: int,
    ticker: str,
    evidence: str = "",
) -> Path:
    """Record how ``artifact`` was produced. Call immediately after saving it."""
    artifact = Path(artifact)
    target = sidecar_path(artifact)
    payload = {
        "artefact": artifact.name,
        "ticker": ticker.upper(),
        "data_source": data_source,
        "rows": int(rows),
        "n_features": int(n_features),
        "trained_at": datetime.now(timezone.utc).isoformat(),
        "sha256": hashlib.sha256(artifact.read_bytes()).hexdigest(),
        "evidence": evidence,
    }
    target.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
    return target
