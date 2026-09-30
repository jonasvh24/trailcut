# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["ultralytics>=8.3", "onnx", "onnxslim", "onnxruntime"]
# ///
"""Rebuild model/MDV6-yolov10-c.onnx from the published MegaDetector v6 weights.

Run with:  uv run tools/export_model.py
"""

import shutil
import urllib.request
from pathlib import Path

from ultralytics import YOLO

NAME = "MDV6-yolov10-c"
URL = f"https://zenodo.org/records/15398270/files/{NAME}.pt?download=1"
MODEL_DIR = Path(__file__).resolve().parent.parent / "model"

weights = MODEL_DIR / f"{NAME}.pt"
if not weights.exists():
    with urllib.request.urlopen(URL, timeout=60) as response, weights.open("wb") as out:
        shutil.copyfileobj(response, out)

# dynamic=True lets the page pick the picture size per video and per backend.
YOLO(str(weights), task="detect").export(format="onnx", dynamic=True, simplify=True, opset=17, imgsz=1280)
weights.unlink()
print(f"Wrote {MODEL_DIR / (NAME + '.onnx')}")
