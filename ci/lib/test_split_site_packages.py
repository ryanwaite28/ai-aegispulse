"""deploy/docker/split-site-packages.py (NFR-15): bounded layer directories, a package larger than one directory is
spread file by file, and the merged directories give back the original tree."""

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "docker" / "split-site-packages.py"
spec = importlib.util.spec_from_file_location("split_site_packages", SCRIPT)
assert spec is not None
assert spec.loader is not None
split = importlib.util.module_from_spec(spec)
spec.loader.exec_module(split)

MB = 1_000_000


def _file(path: Path, mb: float) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * int(mb * MB))


def _tree(root: Path) -> dict[str, int]:
    return {str(p.relative_to(root)): p.stat().st_size for p in root.rglob("*") if p.is_file()}


def _merged(out: Path, count: int) -> dict[str, int]:
    merged: dict[str, int] = {}
    for i in range(count):
        for rel, n in _tree(out / str(i)).items():
            assert rel not in merged, f"{rel} in two layers"
            merged[rel] = n
    return merged


def test_a_package_larger_than_one_directory_is_spread_and_merges_back(tmp_path: Path) -> None:
    src, out = tmp_path / "site", tmp_path / "layers"
    _file(src / "boto3" / "a.py", 1)
    for name in ("libarrow.so", "libparquet.so", "libflight.so"):
        _file(src / "pyarrow" / name, 4)
    _file(src / "pyarrow" / "include" / "h.h", 0.5)
    before = _tree(src)
    assert split.main([str(src), str(out), "4", "5"]) == 0
    for i in range(4):
        assert sum(_tree(out / str(i)).values()) <= 5 * MB
    assert _merged(out, 4) == before


def test_a_single_file_over_the_limit_fails(tmp_path: Path) -> None:
    src, out = tmp_path / "site", tmp_path / "layers"
    _file(src / "pkg" / "huge.so", 6)
    args = [str(src), str(out), "4", "5"]
    assert split.main(args) == 1


@pytest.mark.parametrize("count", [2, 4])
def test_small_packages_keep_whole_and_ordered(tmp_path: Path, count: int) -> None:
    src, out = tmp_path / "site", tmp_path / "layers"
    for name in ("a", "b", "c"):
        _file(src / name / "m.py", 1)
    assert split.main([str(src), str(out), str(count), "5"]) == 0
    assert sorted(p.name for p in (out / "0").iterdir()) == ["a", "b", "c"]
