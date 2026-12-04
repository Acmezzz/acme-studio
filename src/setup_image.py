"""Prepare a private copy of the local image runtime and its model files."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

from image_engine import MODEL_DIR, MODELS, RUNTIME


def trim_runtime(runtime):
    """Remove Comfy web UI assets that the private API process never uses."""
    root = runtime.resolve()
    packages = root / "python/Lib/site-packages"
    candidates = [
        packages / "comfyui_frontend_package/static",
        packages / "comfyui_embedded_docs/docs",
        *(media / "templates" for media in packages.glob("comfyui_workflow_templates_media_*") if media.is_dir()),
    ]
    removed = 0
    for folder in candidates:
        if not folder.is_dir():
            continue
        if folder.resolve() != folder or not folder.is_relative_to(root):
            raise ValueError(f"Unexpected runtime asset location: {folder}")
        removed += sum(file.stat().st_size for file in folder.rglob("*") if file.is_file())
        shutil.rmtree(folder)
    # Comfy registers /docs as a static route when the package is installed.
    docs_package = packages / "comfyui_embedded_docs"
    if docs_package.is_dir():
        (docs_package / "docs").mkdir(exist_ok=True)
    return removed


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
        trim_runtime(stage)
        for name in MODELS:
            target = MODEL_DIR / name
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                link_file(shared / name, target)
        stage.rename(RUNTIME)


if __name__ == "__main__":
    import sys

    if sys.argv[1:] == ["--trim"]:
        print(f"Removed {trim_runtime(RUNTIME):,} bytes of web assets.")
    else:
        setup(Path(sys.argv[1] if len(sys.argv) > 1 else r"D:\Comfy-Desktop"))
    print(RUNTIME)
