"""Explicit local model resources. Inference never installs or downloads models."""
from contextlib import contextmanager
from hashlib import sha256
from importlib.metadata import version
from pathlib import Path
import json
import math
import socket


def load_resources(manifest_path, provider, languages=()):
    path = Path(manifest_path).resolve(strict=True)
    data = json.loads(path.read_text(encoding="utf-8"))
    if set(data) != {"version","provider","languages","resources"} or data.get("version") != "1.0.0" or data.get("provider") != provider:
        raise ValueError("E_MODEL_MANIFEST: provider/version mismatch")
    if not set(languages).issubset(set(data.get("languages", []))):
        raise ValueError("E_MODEL_LANGUAGE: requested language is unsupported")
    if not isinstance(data["languages"],list) or not data["languages"] or any(not isinstance(language,str) or not language for language in data["languages"]):
        raise ValueError("E_MODEL_LANGUAGE: invalid language declaration")
    files = {}
    for item in data.get("resources", []):
        if set(item) != {"id","path","sha256","source","license","version"}:
            raise ValueError("E_MODEL_MANIFEST: invalid resource fields")
        relative = Path(item.get("path", ""))
        if not relative.parts or relative.is_absolute() or ".." in relative.parts:
            raise ValueError("E_MODEL_PATH: resources must be package-relative")
        source = path.parent / relative
        if any(parent.is_symlink() for parent in [source, *source.parents] if parent != path.parent.parent):
            raise ValueError("E_MODEL_PATH: symbolic links are not resources")
        if not source.is_file():
            raise ValueError(f"E_MODEL_MISSING: {relative}")
        digest = sha256(source.read_bytes()).hexdigest()
        if digest != item.get("sha256"):
            raise ValueError(f"E_MODEL_DIGEST: {relative}")
        if not all(isinstance(item.get(key), str) and item[key].strip() for key in ("id", "source", "license", "version")):
            raise ValueError("E_MODEL_PROVENANCE: id, source, license and version are required")
        if item["id"] in files:
            raise ValueError("E_MODEL_MANIFEST: duplicate resource ID")
        files[item["id"]] = str(source)
    if not files:
        raise ValueError("E_MODEL_MISSING: no resources declared")
    return data, files


@contextmanager
def offline_network():
    original_connect, original_connect_ex = socket.socket.connect, socket.socket.connect_ex
    original_lookup, original_sendto = socket.getaddrinfo, socket.socket.sendto
    def blocked(*args, **kwargs):
        raise RuntimeError("E_OFFLINE_NETWORK: model inference attempted a network connection")
    socket.socket.connect = blocked
    socket.socket.connect_ex = blocked
    socket.getaddrinfo = blocked
    socket.socket.sendto = blocked
    try:
        yield
    finally:
        socket.socket.connect, socket.socket.connect_ex = original_connect, original_connect_ex
        socket.getaddrinfo, socket.socket.sendto = original_lookup, original_sendto


class RapidOcrProvider:
    name = "rapidocr-onnxruntime"
    def __init__(self, manifest_path, languages):
        self.resources, files = load_resources(manifest_path, self.name, languages)
        missing = {"detection", "classification", "recognition", "dictionary"} - files.keys()
        if missing:
            raise ValueError(f"E_MODEL_MISSING: {sorted(missing)}")
        dictionary=Path(files["dictionary"]).read_text(encoding="utf-8").splitlines()
        if not dictionary or any(not entry for entry in dictionary):
            raise ValueError("E_MODEL_DICTIONARY: blank dictionary entries change recognition token indices")
        import numpy as np
        with offline_network():
            from rapidocr_onnxruntime import RapidOCR
        import onnxruntime
        onnxruntime.disable_telemetry_events()
        self.np = np
        self.runtime_version = version("rapidocr-onnxruntime")
        self.runtime_versions = {"rapidocr-onnxruntime":self.runtime_version,"onnxruntime":version("onnxruntime")}
        if self.runtime_version != "1.4.4":
            raise ValueError("E_OCR_VERSION: rapidocr-onnxruntime==1.4.4 is required")
        # The pinned kwargs updater strips rec_ from rec_keys_path; passing a
        # complete local config preserves the dictionary binding reliably.
        from importlib.resources import files as package_files
        from tempfile import TemporaryDirectory
        import yaml
        config = yaml.safe_load(package_files("rapidocr_onnxruntime").joinpath("config.yaml").read_text())
        for section, resource in (("Det","detection"),("Cls","classification"),("Rec","recognition")):
            config[section].update(model_path=files[resource], use_cuda=False, use_dml=False, intra_op_num_threads=1, inter_op_num_threads=1)
        config["Rec"]["rec_keys_path"] = files["dictionary"]
        config["Global"].update(intra_op_num_threads=1, inter_op_num_threads=1)
        self.config_sha256 = sha256(json.dumps(config,sort_keys=True).encode()).hexdigest()
        with TemporaryDirectory(prefix="rapidocr-local-config-") as directory:
            config_path=Path(directory)/"config.yaml"
            config_path.write_text(yaml.safe_dump(config),encoding="utf-8")
            with offline_network():
                self.engine = RapidOCR(config_path=str(config_path))

    def recognize(self, image, langs, psm):
        if not set(langs.split("+")).issubset(self.resources["languages"]):
            raise ValueError("E_MODEL_LANGUAGE: requested language is unsupported")
        with offline_network():
            # RapidOCR ndarray input uses BGR; PIL images are RGB.
            result, _ = self.engine(self.np.asarray(image.convert("RGB"))[:, :, ::-1])
        fields = ("text", "conf", "left", "top", "width", "height", "block_num", "par_num", "line_num", "word_num")
        payload = {key: [] for key in fields}
        for index, item in enumerate(result or []):
            points, text, confidence = item[:3]
            xs, ys = [float(p[0]) for p in points], [float(p[1]) for p in points]
            if not all(math.isfinite(v) for v in [*xs, *ys, float(confidence)]) or not 0 <= confidence <= 1:
                raise ValueError("E_OCR_RESULT: invalid geometry/confidence")
            left, top = max(0, math.floor(min(xs))), max(0, math.floor(min(ys)))
            right, bottom = min(image.width, math.ceil(max(xs))), min(image.height, math.ceil(max(ys)))
            if right <= left or bottom <= top:
                continue
            record = (str(text), float(confidence)*100, left, top, right-left, bottom-top, 1, 1, index+1, 1)
            for key, value in zip(fields, record): payload[key].append(value)
        return payload


class PPStructureProvider:
    """Model candidates remain unapproved evidence, never recovered chart facts."""
    name = "pp-structure-v3"
    def __init__(self, manifest_path, languages):
        self.resources, self.files = load_resources(manifest_path, self.name, languages)
        if "pipeline-config" not in self.files:
            raise ValueError("E_MODEL_MISSING: pipeline-config")
        import yaml
        config = yaml.safe_load(Path(self.files["pipeline-config"]).read_text())
        root = Path(manifest_path).resolve().parent
        verified = {Path(value).resolve() for value in self.files.values()}
        def bind(node):
            if isinstance(node, dict):
                if node.get("model_name") and not node.get("model_dir"):
                    raise ValueError("E_MODEL_MISSING: every configured model requires a local model_dir")
                for key, value in list(node.items()):
                    if key == "model_dir":
                        relative = Path(str(value))
                        if relative.is_absolute() or ".." in relative.parts:
                            raise ValueError("E_MODEL_PATH: model_dir must be relative")
                        directory = root / relative
                        actual = {item.resolve() for item in directory.rglob("*") if item.is_file()}
                        if not actual or not actual.issubset(verified):
                            raise ValueError("E_MODEL_DIGEST: every model file must be in resources")
                        node[key] = str(directory)
                    else: bind(value)
            elif isinstance(node, list):
                for child in node: bind(child)
        bind(config)
        import os
        os.environ["PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK"] = "True"
        with offline_network():
            from paddleocr import PPStructureV3
        self.runtime_version = version("paddleocr")
        self.runtime_versions = {"paddleocr":self.runtime_version,"paddlepaddle":version("paddlepaddle")}
        with offline_network():
            self.engine = PPStructureV3(paddlex_config=config)

    def recognize(self, image_path):
        with offline_network():
            results = list(self.engine.predict(input=str(image_path)))
        return [{"status":"candidate-unapproved", "result":result.json} for result in results]
