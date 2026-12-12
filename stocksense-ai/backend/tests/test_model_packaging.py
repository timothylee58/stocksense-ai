"""Offline packaging contracts: never unpickle host models or start the app."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


BACKEND = Path(__file__).resolve().parents[1]
SCRIPT = BACKEND / "scripts" / "validate_models.py"
FORECAST = ("NVDA", "AAPL", "MSFT", "AMD", "GOOGL", "META", "AMZN", "TSLA")
DIRECTION = ("NVDA",)


def validator():
    spec = importlib.util.spec_from_file_location("packaging_validator", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ModelPackagingTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.models = Path(self.directory.name)

    def bundle(self, forecast=FORECAST, direction=DIRECTION):
        names = [name for ticker in forecast for name in (
            f"{ticker}_lstm.pt", f"{ticker}_lstm_scaler.pkl", f"{ticker}_xgb.pkl",
        )]
        names.extend(f"xgb_{ticker}.json" for ticker in direction)
        for name in names:
            (self.models / name).write_bytes(b"inventory fixture; never deserialize")

    def test_missing_scaler_is_rejected(self):
        gate = validator()
        self.bundle()
        (self.models / "NVDA_lstm_scaler.pkl").unlink()
        with self.assertRaisesRegex(ValueError, "NVDA_lstm_scaler.pkl"):
            gate.validate_files(self.models, FORECAST, DIRECTION)

    def test_missing_direction_model_is_rejected(self):
        gate = validator()
        self.bundle()
        (self.models / "xgb_NVDA.json").unlink()
        with self.assertRaisesRegex(ValueError, "xgb_NVDA.json"):
            gate.validate_files(self.models, FORECAST, DIRECTION)

    def test_complete_separate_bundles_need_only_25_files(self):
        gate = validator()
        self.bundle()
        files = gate.validate_files(self.models, FORECAST, DIRECTION)
        self.assertEqual(len(files), 25)
        self.assertIn(self.models / "AAPL_xgb.pkl", files)
        self.assertIn(self.models / "xgb_NVDA.json", files)
        self.assertNotIn(self.models / "xgb_AAPL.json", files)

    def test_pipeline_requirements_do_not_overlap(self):
        gate = validator()
        self.bundle(forecast=("AAPL",), direction=("NVDA",))
        files = gate.validate_files(self.models, ("AAPL",), ("NVDA",))
        self.assertEqual({path.name for path in files}, {
            "AAPL_lstm.pt", "AAPL_lstm_scaler.pkl", "AAPL_xgb.pkl", "xgb_NVDA.json",
        })

    def test_every_configured_forecast_ticker_is_checked(self):
        gate = validator()
        self.bundle(forecast=("NVDA",))
        with self.assertRaisesRegex(ValueError, "AAPL_lstm.pt"):
            gate.validate_files(self.models, FORECAST, DIRECTION)

    def test_zero_byte_artifacts_are_rejected(self):
        gate = validator()
        self.bundle()
        (self.models / "NVDA_xgb.pkl").write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "NVDA_xgb.pkl"):
            gate.validate_files(self.models, FORECAST, DIRECTION)

    def test_symlink_artifacts_are_rejected(self):
        gate = validator()
        self.bundle()
        path = self.models / "NVDA_lstm.pt"
        path.unlink()
        path.symlink_to(self.models / "NVDA_xgb.pkl")
        with self.assertRaisesRegex(ValueError, "NVDA_lstm.pt"):
            gate.validate_files(self.models, FORECAST, DIRECTION)

    def test_empty_and_invalid_ticker_input_is_rejected(self):
        gate = validator()
        for raw in ("", " ", ",", "NVDA,", "NVDA,,AAPL", "../NVDA", "A/B", "A;B", ".NVDA"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                gate.parse_tickers(raw)
        for forecast, direction in (((), DIRECTION), (FORECAST, ()), (("../NVDA",), DIRECTION)):
            with self.subTest(forecast=forecast), self.assertRaises(ValueError):
                gate.validate_files(self.models, forecast, direction)

    def test_ticker_normalization_keeps_exchange_suffixes(self):
        gate = validator()
        self.assertEqual(gate.parse_tickers(" nvda,brk-b,maybank.kl,NVDA "),
                         ("NVDA", "BRK-B", "MAYBANK.KL"))

    def test_defaults_ignore_quote_and_ingestion_universes(self):
        gate = validator()
        self.assertEqual(gate.advertised_tickers("forecast"), FORECAST)
        self.assertEqual(gate.advertised_tickers("direction"), DIRECTION)
        self.bundle()
        result = self.run_cli("--check-files-only")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("MAYBANK", result.stdout)
        self.assertNotIn("PBBANK", result.stdout)
        self.assertNotIn("WMT", result.stdout)

    def test_custom_manifest_cannot_drop_declared_pipeline_coverage(self):
        gate = validator()
        for raw, pipeline in (("NVDA", "forecast"), ("AAPL", "direction")):
            with self.subTest(pipeline=pipeline), self.assertRaisesRegex(ValueError, "advertised"):
                gate.resolve_tickers(raw, pipeline)
        self.assertEqual(gate.resolve_tickers(",".join((*FORECAST, "TEST")), "forecast"),
                         (*FORECAST, "TEST"))
        self.assertEqual(gate.resolve_tickers("NVDA,AAPL", "direction"), ("NVDA", "AAPL"))

    def test_runtime_versions_match_verified_training_environment(self):
        gate = validator()
        versions = {
            "torch": "2.15.0+cpu", "xgboost-cpu": "3.4.1", "scikit-learn": "1.9.1",
            "numpy": "2.2.6", "pandas": "2.3.3", "pandas-ta": "0.4.71b0", "joblib": "1.6.0",
        }
        gate.validate_versions("3.12.15", versions)
        for name, wrong in (("numpy", "1.26.4"), ("torch", "2.15.0+cu128")):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                gate.validate_versions("3.12.15", {**versions, name: wrong})
        with self.assertRaisesRegex(ValueError, "Python"):
            gate.validate_versions("3.11.9", versions)
        with self.assertRaisesRegex(ValueError, "CUDA"):
            gate.validate_versions("3.12.15", {**versions, "nvidia-cublas-cu12": "12.0"})

    def test_deserialization_gate_rejects_non_linux_before_imports(self):
        gate = validator()
        with patch.object(gate.sys, "platform", "darwin"):
            with self.assertRaisesRegex(ValueError, "target Linux CPU image"):
                gate.validate_runtime()

    def test_cli_rejects_invalid_input_without_loading_application(self):
        result = self.run_cli("--tickers", "", "--check-files-only")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ticker", result.stderr.lower())
        self.assertNotIn("Traceback", result.stderr)

    def test_cli_reports_separate_inventory_not_loading_success(self):
        self.bundle()
        result = self.run_cli("--check-files-only")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report, {
            "validation": "files-only", "artifact_count": 25,
            "pipelines": {
                "forecast": {"tickers": list(FORECAST), "artifact_count": 24},
                "direction": {"tickers": ["NVDA"], "artifact_count": 1},
            },
        })

    def test_cli_pipeline_extensions_do_not_extend_the_other_pipeline(self):
        self.bundle(forecast=(*FORECAST, "WMT"), direction=("NVDA", "JPM"))
        result = self.run_cli("--forecast-tickers", ",".join((*FORECAST, "WMT")),
                              "--direction-tickers", "NVDA,JPM", "--check-files-only")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["artifact_count"], 29)
        self.assertEqual(report["pipelines"]["forecast"]["artifact_count"], 27)
        self.assertEqual(report["pipelines"]["direction"]["artifact_count"], 2)

    def test_cli_legacy_manifest_still_cannot_drop_coverage(self):
        self.bundle()
        result = self.run_cli("--tickers", "NVDA", "--check-files-only")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("advertised", result.stderr)

    def test_loading_requires_explicit_trust(self):
        self.bundle()
        result = self.run_cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("trusted", result.stderr.lower())

    def test_trusted_loading_dispatches_separate_pipeline_manifests(self):
        gate = validator()
        self.bundle()
        with patch.object(gate, "validate_runtime", return_value={}), \
                patch.object(gate, "load_bundle") as load:
            self.assertEqual(gate.main(["--models-dir", str(self.models), "--trusted-artifacts"]), 0)
        load.assert_called_once_with(self.models.resolve(), FORECAST, DIRECTION)

    def run_cli(self, *arguments):
        # Isolated cwd/environment, and a network-denying audit hook in the child.
        bootstrap = """
import runpy, socket, sys
def offline(event, args):
    if event == 'socket.__new__' and args[1] in (socket.AF_INET, socket.AF_INET6):
        raise AssertionError('network disabled')
    if event == 'socket.getaddrinfo':
        raise AssertionError('DNS disabled')
sys.addaudithook(offline)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""
        return subprocess.run(
            [sys.executable, "-I", "-B", "-c", bootstrap, str(SCRIPT),
             "--models-dir", str(self.models), *arguments],
            cwd=self.models,
            env={"PATH": os.defpath, "PYTHONDONTWRITEBYTECODE": "1",
                 "MOOMOO_ENABLED": "false", "MOOMOO_TRADE_ENABLED": "false",
                 "CLICKHOUSE_ENABLED": "false", "DEMO_MODE": "false", "SUPABASE_URL": ""},
            capture_output=True, text=True, check=False,
        )


if __name__ == "__main__":
    unittest.main()
