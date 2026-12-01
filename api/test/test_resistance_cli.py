"""The application passes explicit files to the native resistance CLI."""
import json

import numpy as np
import rasterio
from rasterio.transform import from_origin

import tasks
from services.pipeline_io import wgs84_to_bng


def test_native_command_uses_direct_files_and_model_only_config(tmp_path, monkeypatch):
    monkeypatch.setattr(tasks, "wif", lambda *args: None)
    monkeypatch.setattr(tasks, "fetch_landscape_inputs", lambda *args: None)
    monkeypatch.setattr(tasks._shutil, "which", lambda name: "/usr/local/bin/mini-connectivity")
    params = {"landscape_rankmax": 8, "landscape_resmax": 100, "landscape_xmax": 5, "resolution": 10}
    _, cmd, cwd, _ = tasks._build_pipeline_cmd("resistance", str(tmp_path), {}, [], params)
    assert cmd == [
        "/usr/local/bin/mini-connectivity", "resistance", "--model", str(tmp_path / "landscape-model.json"),
        "--landcover", str(tmp_path / "lcm.tif"),
        "--buildings", str(tmp_path / "buildings.geojson"),
        "--all-layers", "--output-dir", str(tmp_path),
    ]
    model = json.loads((tmp_path / "landscape-model.json").read_text())
    assert model["output"] == "nodes.landscape_res"
    assert model["nodes"]["landscape_res"]["operations"][1]["parameters"] == {
        "input_range": [0, 8], "base_range": [0, 1], "exponent": 5,
        "scale": 100, "offset": 0, "above": 100,
    }
    assert cwd == str(tmp_path)


def test_landscape_result_still_prepares_application_sources_and_ground(tmp_path, monkeypatch):
    roost = {"lng": -3.589, "lat": 50.559, "radius_meters": 100}
    easting, northing = wgs84_to_bng(roost["lng"], roost["lat"])
    transform = from_origin(easting - 160, northing + 160, 10, 10)
    values = np.full((32, 32), 5, dtype=np.float32)
    with rasterio.open(tmp_path / "total_resistance.tif", "w", driver="GTiff", width=32, height=32,
                       count=1, dtype="float32", crs="EPSG:27700", transform=transform) as raster:
        raster.write(values, 1)
    monkeypatch.setattr(tasks, "_build_pipeline_cmd", lambda *args: (True, ["mini-connectivity", "resistance"], str(tmp_path), {}))
    monkeypatch.setattr(tasks, "_run_subprocess", lambda *args: ("", "", 0))
    monkeypatch.setattr(tasks, "_build_result_layers", lambda *args: [])
    task = type("Task", (), {"request": type("Request", (), {"id": "job"})()})()
    tasks._run_resistance_pipeline(task, str(tmp_path), "resistance", roost, [], {"n_circles": 5})
    with rasterio.open(tmp_path / "circuitscape/resistance.asc") as raster:
        np.testing.assert_array_equal(raster.read(1), values)
    with rasterio.open(tmp_path / "circuitscape/source.asc") as raster:
        assert np.count_nonzero(raster.read(1) == 1) > 0
    with rasterio.open(tmp_path / "circuitscape/ground.asc") as raster:
        assert np.count_nonzero(raster.read(1) == 1) == 1
