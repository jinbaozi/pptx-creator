#!/usr/bin/env python3
"""Inject an 11 px baseline error only in the first layout. Never edit a reference or score."""
import json
import os
from pathlib import Path
import subprocess
import sys

args = sys.argv[1:]
if Path(args[0]).name != "analyze_images.py":
    os.execv(sys.executable, [sys.executable, *args])

subprocess.run([sys.executable, *args], check=True)
path = Path(args[args.index("--output") + 1])
analysis = json.loads(path.read_text(encoding="utf-8"))
title = next(obj for obj in analysis["slides"][0]["objects"] if obj["type"] == "text")
title["renderBox"]["y"] += 11
path.write_text(json.dumps(analysis), encoding="utf-8")
subprocess.run([
    sys.executable, Path(args[0]).with_name("rebuild_reconstruction_plan.py"), path,
    "--package-root", path.parent, "--report", "reports/reconstruction-plan.json",
], check=True)
