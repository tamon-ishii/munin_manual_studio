#!/usr/bin/env python3
"""Launch Manual Studio from any working directory using only the standard library."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


PROJECT_ROOT = Path(__file__).resolve().parent
IGNORED_BUILD_DIRS = frozenset({"target", "node_modules", ".git"})
MARKITS_DESKTOP_INPUTS = (
    "crates/markits/apps/desktop/index.html",
    "crates/markits/apps/desktop/src",
    "crates/markits/apps/desktop/package.json",
    "crates/markits/apps/desktop/package-lock.json",
    "crates/markits/apps/desktop/tsconfig.json",
    "crates/markits/apps/desktop/vite.config.ts",
)
BUILD_INPUTS = (
    "Cargo.toml",
    "Cargo.lock",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "apps/manual-studio/index.html",
    "apps/manual-studio/dialog.html",
    "apps/manual-studio/proofreading.html",
    "apps/manual-studio/vite.config.ts",
    "apps/manual-studio/tsconfig.json",
    "apps/manual-studio/src",
    "apps/manual-studio/src-tauri/Cargo.toml",
    "apps/manual-studio/src-tauri/build.rs",
    "apps/manual-studio/src-tauri/tauri.conf.json",
    "apps/manual-studio/src-tauri/src",
    "apps/manual-studio/src-tauri/capabilities",
    "apps/manual-studio/src-tauri/icons",
    "crates/manual-core/src",
    "crates/manual-core/Cargo.toml",
    "crates/analysis-core/src",
    "crates/analysis-core/assets",
    "crates/analysis-core/Cargo.toml",
    "skills/moduleloom-diagnostics/SKILL.md",
    "crates/markits/src",
    "crates/markits/Cargo.toml",
    "crates/markits/Cargo.lock",
    *MARKITS_DESKTOP_INPUTS,
    "crates/markits/apps/desktop/src-tauri/Cargo.toml",
    "crates/markits/apps/desktop/src-tauri/build.rs",
    "crates/markits/apps/desktop/src-tauri/tauri.conf.json",
    "crates/markits/apps/desktop/src-tauri/tauri.windows.conf.json",
    "crates/markits/apps/desktop/src-tauri/src",
    "crates/markits/apps/desktop/src-tauri/capabilities",
    "crates/markits/apps/desktop/src-tauri/icons",
    "crates/markits/apps/desktop/src-tauri/windows",
)


def _iter_input_files(paths: tuple[str, ...]):
    for relative in paths:
        source = PROJECT_ROOT / relative
        if source.is_file():
            yield source
        elif source.is_dir():
            for root, dirnames, filenames in os.walk(source):
                dirnames[:] = [name for name in dirnames if name not in IGNORED_BUILD_DIRS]
                root_path = Path(root)
                for filename in filenames:
                    yield root_path / filename


def _paths_newer_than(paths: tuple[str, ...], reference_mtime: float) -> bool:
    return any(path.stat().st_mtime > reference_mtime for path in _iter_input_files(paths))


def source_is_newer(binary: Path) -> bool:
    return _paths_newer_than(BUILD_INPUTS, binary.stat().st_mtime)


def markits_frontend_needs_build() -> bool:
    dist_index = PROJECT_ROOT / "crates/markits/apps/desktop/dist/index.html"
    if not dist_index.is_file():
        return True
    return _paths_newer_than(MARKITS_DESKTOP_INPUTS, dist_index.stat().st_mtime)


def cargo_lock_flags(locked: bool = False) -> list[str]:
    ci_value = os.environ.get("CI", "").strip().lower()
    if locked or ci_value not in ("", "0", "false", "no"):
        return ["--locked"]
    return []


def required_tool(name: str) -> str:
    executable = shutil.which(name)
    if executable is None:
        raise RuntimeError(f"初回ビルドには {name} が必要です。インストールしてください。")
    return executable


def prepare_frontend(npm: str, directory: Path = PROJECT_ROOT) -> None:
    if not (directory / "node_modules").is_dir():
        subprocess.run([npm, "ci"], cwd=directory, check=True)


def prepare_markits_sources() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="backslashreplace")
    directory = PROJECT_ROOT / "crates/markits"
    required = (directory / "Cargo.toml", directory / "apps/desktop/package.json")
    if all(path.is_file() for path in required):
        return
    if not (PROJECT_ROOT / ".git").exists() or not (PROJECT_ROOT / ".gitmodules").is_file():
        raise RuntimeError("MarkItsのソースがありません。git clone --recurse-submodules で取得してください。")
    git = required_tool("git")
    backup = None
    if directory.is_dir() and not (directory / ".git").exists() and any(directory.iterdir()):
        backup_root = PROJECT_ROOT / ".munin/launcher-backups"
        backup_root.mkdir(parents=True, exist_ok=True)
        backup = Path(tempfile.mkdtemp(prefix="markits-", dir=backup_root)) / "markits"
        shutil.move(str(directory), str(backup))
        print(f"MarkItsの既存ファイルを保管しました: {backup}", flush=True)
    print("MarkItsサブモジュールを取得します。", flush=True)
    subprocess.run([git, "submodule", "update", "--init", "--recursive", "--", "crates/markits"],
                   cwd=PROJECT_ROOT, check=True)
    if not all(path.is_file() for path in required):
        raise RuntimeError("MarkItsの取得後もビルドに必要なファイルがありません。サブモジュールの状態を確認してください。")
    if backup is not None:
        for relative in ("apps/desktop/node_modules", "apps/desktop/src-tauri/target", "target"):
            previous, restored = backup / relative, directory / relative
            if previous.is_dir() and not restored.exists():
                restored.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(previous), str(restored))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Manual Studioをローカルで起動します。初回は自動でビルドします。")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--build", action="store_true", help="現在のソースからビルドして起動")
    mode.add_argument("--dev", action="store_true", help="変更を反映する開発モードで起動")
    parser.add_argument("--locked", action="store_true", help="Cargo.lock の更新を禁止してビルド")
    return parser.parse_args()


def target_directory() -> Path:
    target = Path(os.environ.get("CARGO_TARGET_DIR", "target"))
    return target if target.is_absolute() else PROJECT_ROOT / target


def cached_binary(target: Path) -> Path | None:
    binary_name = "manual-studio.exe" if sys.platform == "win32" else "manual-studio"
    candidates = [target / profile / binary_name for profile in ("debug", "release")]
    if sys.platform == "win32":
        candidates.append(target / "debug/manual-studio-launcher.exe")
    candidates = [candidate for candidate in candidates if candidate.is_file() and os.access(candidate, os.X_OK)]
    if not candidates:
        return None
    latest = max(candidates, key=lambda candidate: candidate.stat().st_mtime)
    manualctl_name = "manualctl.exe" if sys.platform == "win32" else "manualctl"
    if source_is_newer(latest) or not (latest.parent / manualctl_name).is_file():
        return None
    return latest


def build_application(target: Path, locked: bool = False) -> Path:
    print("Manual Studioの変更を検出したため、最新のソースからビルドします。", flush=True)
    npm = required_tool("npm")
    cargo = required_tool("cargo")
    markits_frontend = PROJECT_ROOT / "crates/markits/apps/desktop"
    prepare_frontend(npm)
    if markits_frontend_needs_build():
        prepare_frontend(npm, markits_frontend)
        subprocess.run([npm, "run", "manual:build-markits"], cwd=PROJECT_ROOT, check=True)
    subprocess.run([npm, "exec", "--", "tsc", "-p", "apps/manual-studio/tsconfig.json"], cwd=PROJECT_ROOT, check=True)
    subprocess.run([npm, "exec", "--", "vite", "build", "--config", "apps/manual-studio/vite.config.ts"], cwd=PROJECT_ROOT, check=True)
    lock_flags = cargo_lock_flags(locked)
    subprocess.run([cargo, "build", *lock_flags, "-p", "manual-core", "--bin", "manualctl", "--target-dir", str(target)], cwd=PROJECT_ROOT, check=True)
    if sys.platform == "win32":
        # An older running Studio may still hold manual-studio.exe open. Build
        # to a dedicated artifact that this launcher never executes in place.
        binary = target / "debug/manual-studio-launcher.exe"
        subprocess.run([cargo, "rustc", *lock_flags, "-p", "manual-studio", "--bin", "manual-studio",
                        "--target-dir", str(target), "--", "-o", str(binary)], cwd=PROJECT_ROOT, check=True)
        return binary
    subprocess.run([cargo, "build", *lock_flags, "-p", "manual-studio", "--target-dir", str(target)], cwd=PROJECT_ROOT, check=True)
    return target / "debug/manual-studio"


def _sync_windows_runtime(binary: Path, runtime: Path) -> Path:
    runtime.mkdir(parents=True, exist_ok=True)
    artifacts: list[tuple[Path, str]] = [(binary, "manual-studio.exe")]
    cli = binary.parent / "manualctl.exe"
    if cli.is_file():
        artifacts.append((cli, cli.name))
    for library in binary.parent.glob("*.dll"):
        artifacts.append((library, library.name))

    desired_names = {dest_name for _, dest_name in artifacts}
    for existing in list(runtime.iterdir()):
        if existing.name not in desired_names:
            if existing.is_dir():
                shutil.rmtree(existing)
            else:
                existing.unlink()

    for source, dest_name in artifacts:
        dest = runtime / dest_name
        src_stat = source.stat()
        if dest.is_file():
            dst_stat = dest.stat()
            if dst_stat.st_size == src_stat.st_size and dst_stat.st_mtime_ns == src_stat.st_mtime_ns:
                continue
        shutil.copy2(source, dest)
    return runtime / "manual-studio.exe"


def launch(binary: Path) -> int:
    environment = os.environ.copy()
    environment["PATH"] = str(binary.parent) + os.pathsep + environment.get("PATH", "")
    if sys.platform == "win32":
        # Windows locks running executables. Keep Cargo outputs free for the
        # next rebuild, including the CLI used by the frontend's RPC bridge.
        # Reuse a stable target/runtime-win32 cache so unchanged binaries keep
        # SmartScreen/App Control warmth, falling back to a temp directory if
        # an active process holds locks during a runtime update.
        stable_runtime = binary.parent.parent / "runtime-win32"
        try:
            executable = _sync_windows_runtime(binary, stable_runtime)
            environment["PATH"] = str(stable_runtime) + os.pathsep + environment["PATH"]
            return subprocess.run([str(executable)], cwd=PROJECT_ROOT, env=environment, check=False).returncode
        except OSError:
            with tempfile.TemporaryDirectory(prefix="munin-runtime-", ignore_cleanup_errors=True) as directory:
                runtime = Path(directory)
                executable = _sync_windows_runtime(binary, runtime)
                environment["PATH"] = str(runtime) + os.pathsep + environment["PATH"]
                return subprocess.run([str(executable)], cwd=PROJECT_ROOT, env=environment, check=False).returncode
    return subprocess.run([str(binary)], cwd=PROJECT_ROOT, env=environment, check=False).returncode


def run_development_mode(locked: bool = False) -> int:
    npm = required_tool("npm")
    cargo = required_tool("cargo")
    prepare_frontend(npm)
    markits_frontend = PROJECT_ROOT / "crates/markits/apps/desktop"
    prepare_frontend(npm, markits_frontend)
    target = target_directory()
    subprocess.run([cargo, "build", *cargo_lock_flags(locked), "-p", "manual-core", "--bin", "manualctl", "--target-dir", str(target)], cwd=PROJECT_ROOT, check=True)
    environment = os.environ.copy()
    environment["PATH"] = str(target / "debug") + os.pathsep + environment.get("PATH", "")
    return subprocess.run([npm, "run", "manual:app"], cwd=PROJECT_ROOT, env=environment, check=False).returncode


def main() -> int:
    args = parse_args()

    try:
        prepare_markits_sources()
        if args.dev:
            return run_development_mode(locked=args.locked)
        target = target_directory()
        binary = None if args.build else cached_binary(target)
        return launch(binary or build_application(target, locked=args.locked))
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"起動できませんでした: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
