"""Offline release gate contracts; fixtures never contact AWS."""
import copy
import json

import pytest


IMAGE = "123456789012.dkr.ecr.ap-southeast-1.amazonaws.com/stocksense/backend@sha256:" + "a" * 64


@pytest.fixture
def source():
    return {
        "AutoDeploymentsEnabled": False,
        "AuthenticationConfiguration": {"AccessRoleArn": "fixture-role"},
        "ImageRepository": {
            "ImageRepositoryType": "ECR",
            "ImageIdentifier": "fixture-previous-image",
            "ImageConfiguration": {
                "Port": "8000",
                "RuntimeEnvironmentVariables": {
                    "READ_ONLY_MODE": "true",
                    "DEMO_MODE": "false",
                    "MOOMOO_ENABLED": "false",
                    "MOOMOO_TRADE_ENABLED": "false",
                    "MOOMOO_TRD_ENV": "SIMULATE",
                    "CLICKHOUSE_ENABLED": "false",
                    "ALLOWED_ORIGINS": '["https://fixture.vercel.app"]',
                },
                "RuntimeEnvironmentSecrets": {"SECRET_KEY": "fixture-secret-reference"},
            },
        },
    }


def test_release_replaces_only_image_and_preserves_source(source):
    from scripts.prepare_app_runner_release import prepare_source
    original = copy.deepcopy(source)
    prepared = prepare_source(source, IMAGE)
    assert prepared["ImageRepository"]["ImageIdentifier"] == IMAGE
    prepared["ImageRepository"]["ImageIdentifier"] = "fixture-previous-image"
    assert prepared == original
    assert source == original


@pytest.mark.parametrize("name,value", [
    ("READ_ONLY_MODE", "false"),
    ("DEMO_MODE", "true"),
    ("MOOMOO_ENABLED", "true"),
    ("MOOMOO_TRADE_ENABLED", "true"),
    ("MOOMOO_TRD_ENV", "REAL"),
    ("CLICKHOUSE_ENABLED", "true"),
    ("READ_ONLY_MODE", None),
])
def test_release_refuses_unsafe_or_missing_public_flags(source, name, value):
    from scripts.prepare_app_runner_release import prepare_source
    variables = source["ImageRepository"]["ImageConfiguration"]["RuntimeEnvironmentVariables"]
    if value is None:
        del variables[name]
    else:
        variables[name] = value
    with pytest.raises(ValueError, match=name):
        prepare_source(source, IMAGE)


@pytest.mark.parametrize("location", ["RuntimeEnvironmentSecrets", "RuntimeEnvironmentVariables"])
def test_release_refuses_case_insensitive_flag_overrides(source, location):
    from scripts.prepare_app_runner_release import prepare_source
    source["ImageRepository"]["ImageConfiguration"][location]["read_only_mode"] = "hidden-fixture-value"
    with pytest.raises(ValueError) as error:
        prepare_source(source, IMAGE)
    assert "hidden-fixture-value" not in str(error.value)


def test_release_refuses_automatic_deployment_bypass(source):
    from scripts.prepare_app_runner_release import prepare_source
    source["AutoDeploymentsEnabled"] = True
    with pytest.raises(ValueError, match="AutoDeploymentsEnabled"):
        prepare_source(source, IMAGE)


@pytest.mark.parametrize("image", ["fixture:latest", "fixture@sha256:short"])
def test_release_requires_immutable_digest(source, image):
    from scripts.prepare_app_runner_release import prepare_source
    with pytest.raises(ValueError, match="digest"):
        prepare_source(source, image)


def test_cli_checks_without_output_and_prepares_exact_source(source, tmp_path):
    from scripts.prepare_app_runner_release import main
    before = tmp_path / "before.json"
    after = tmp_path / "after.json"
    before.write_text(json.dumps(source))
    assert main([str(before)]) == 0
    assert not after.exists()
    assert main([str(before), str(after), IMAGE]) == 0
    prepared = json.loads(after.read_text())
    assert prepared["ImageRepository"]["ImageIdentifier"] == IMAGE
    assert prepared["AuthenticationConfiguration"] == {"AccessRoleArn": "fixture-role"}


def test_cli_leaves_no_output_for_rejected_configuration(source, tmp_path):
    from scripts.prepare_app_runner_release import main
    source["AutoDeploymentsEnabled"] = True
    before = tmp_path / "before.json"
    after = tmp_path / "after.json"
    before.write_text(json.dumps(source))
    assert main([str(before), str(after), IMAGE]) == 1
    assert not after.exists()
