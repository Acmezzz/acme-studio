"""Prepare a private copy of the local image runtime and its four model files."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

from image_engine import MODEL_DIR, MODELS, RUNTIME


def link_file(source, target):
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)


def setup(desktop):
    install = desktop / "ComfyUI-Installs/ComfyUI"
    shared = desktop / "ComfyUI-Shared/models"
    packages = install / "ComfyUI/.venv/Lib/site-packages"
    for path in [install / "standalone-env/python.exe", packages / "torch/__init__.py",
                 *((MODEL_DIR / name) if (MODEL_DIR / name).is_file() else (shared / name) for name in MODELS)]:
        if not path.is_file():
            raise FileNotFoundError(path)
    if RUNTIME.exists():
        raise FileExistsError(RUNTIME)

    with tempfile.TemporaryDirectory(prefix="acme-image-", dir=RUNTIME.parent) as tmp:
        stage = Path(tmp) / "runtime"
        shutil.copytree(install / "standalone-env", stage / "python", copy_function=link_file,
                        ignore=shutil.ignore_patterns("site-packages", "__pycache__", "*.pdb"))
        shutil.copytree(packages, stage / "python/Lib/site-packages", copy_function=link_file,
                        ignore=shutil.ignore_patterns("__pycache__", "*.pdb"))
        archive = Path(tmp) / "core.zip"
        subprocess.run(["git", "-C", str(install / "ComfyUI"), "archive", "--format=zip",
                        "-o", str(archive), "HEAD"], check=True)
        with ZipFile(archive) as files:
            files.extractall(stage / "core")
        for name in MODELS:
            target = MODEL_DIR / name
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                link_file(shared / name, target)
        stage.rename(RUNTIME)


if __name__ == "__main__":
    import sys

    setup(Path(sys.argv[1] if len(sys.argv) > 1 else r"D:\Comfy-Desktop"))
    print(RUNTIME)
