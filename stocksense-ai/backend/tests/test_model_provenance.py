"""Model artefact identity — the metadata the demo-fit artefact was missing."""
import hashlib
import json

import pytest

from app.core import model_provenance


def _digest(path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_sha256_identifies_the_exact_bytes(tmp_path):
    p = tmp_path / "xgb_NVDA.json"
    p.write_text(json.dumps({"learner": {"learner_model_param": {"num_feature": "18"}}}))
    prov = model_provenance.artifact_provenance(p)
    assert prov["model_sha256"] == _digest(p)


def test_feature_width_is_read_without_loading_the_model(tmp_path):
    p = tmp_path / "xgb_NVDA.json"
    p.write_text(json.dumps({"learner": {"learner_model_param": {"num_feature": "18"}}}))
    assert model_provenance.artifact_provenance(p)["model_n_features"] == 18


def test_non_json_artefact_yields_zero_width(tmp_path):
    p = tmp_path / "NVDA_xgb.pkl"
    p.write_bytes(b"\x80\x05not-json")
    prov = model_provenance.artifact_provenance(p)
    assert prov["model_n_features"] == 0
    assert len(prov["model_sha256"]) == 64


def test_absent_artefact_is_recorded_as_missing(tmp_path):
    prov = model_provenance.artifact_provenance(tmp_path / "xgb_WMT.json")
    assert prov["model_source"] == "missing"
    assert prov["model_sha256"] == ""


def test_sidecar_records_the_training_source(tmp_path):
    p = tmp_path / "xgb_NVDA.json"
    p.write_text(json.dumps({"learner": {"learner_model_param": {"num_feature": "17"}}}))
    model_provenance.write_provenance(
        p, data_source="real-market", rows=500, n_features=17, ticker="NVDA",
    )
    prov = model_provenance.artifact_provenance(p)
    assert prov["model_source"] == "real-market"
    assert prov["model_sha256"] == _digest(p)


def test_hash_mismatch_is_not_silently_trusted(tmp_path):
    """An artefact rewritten after training must not inherit the old source label."""
    p = tmp_path / "xgb_NVDA.json"
    p.write_text(json.dumps({"learner": {"learner_model_param": {"num_feature": "17"}}}))
    model_provenance.write_provenance(
        p, data_source="real-market", rows=500, n_features=17, ticker="NVDA",
    )
    p.write_text(json.dumps({"learner": {"learner_model_param": {"num_feature": "18"}}}))
    prov = model_provenance.artifact_provenance(p)
    assert prov["model_source"] == "provenance-stale"


def test_sidecar_without_artefact_does_not_explode(tmp_path):
    (tmp_path / "xgb_NVDA.provenance.json").write_text(json.dumps({"data_source": "real-market"}))
    prov = model_provenance.artifact_provenance(tmp_path / "xgb_NVDA.json")
    assert prov["model_source"] == "missing"


def test_unreadable_sidecar_falls_back_to_unknown(tmp_path):
    p = tmp_path / "xgb_NVDA.json"
    p.write_text("{}")
    p.with_name("xgb_NVDA.provenance.json").write_text("{broken")
    assert model_provenance.artifact_provenance(p)["model_source"] == "unknown"


@pytest.mark.parametrize("width", [17, 18])
def test_width_survives_both_contracts(tmp_path, width):
    p = tmp_path / "xgb_NVDA.json"
    p.write_text(json.dumps({"learner": {"learner_model_param": {"num_feature": str(width)}}}))
    assert model_provenance.artifact_provenance(p)["model_n_features"] == width
