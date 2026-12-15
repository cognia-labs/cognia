"""Record the final release payloads without unpacking archives a second time."""
import heapq
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path


def expanded(files):
    entries = [{"path": name, "bytes": size} for name, size in files]
    if not entries:
        raise ValueError("empty release payload")
    return {
        "expandedBytes": sum(item["bytes"] for item in entries),
        "largest": heapq.nlargest(10, entries, key=lambda item: item["bytes"]),
    }


def payload(root):
    return expanded(
        (path.relative_to(root).as_posix(), path.stat().st_size)
        for path in root.rglob("*") if not path.is_symlink() and path.is_file()
    )


def archive(path):
    with zipfile.ZipFile(path) as files:
        contents = expanded((item.filename, item.file_size) for item in files.infolist() if not item.is_dir())
    return {"downloadBytes": path.stat().st_size, **contents}


def desktop(bundle, root):
    # The MSI and NSIS installer are alternatives, never sum their downloads.
    files = {
        path.relative_to(bundle).as_posix(): path.stat().st_size
        for path in bundle.glob("*/*")
        if path.is_file() and path.name.endswith((".dmg", ".app.tar.gz", ".msi", ".exe", ".AppImage", ".deb", ".rpm"))
    }
    if not files:
        raise ValueError("no installers found")
    sizes = {f"{name.split('/')[0]}.{name.split('.')[-1]}Bytes": size for name, size in files.items()}
    return {**payload(root), **sizes, "artifacts": files}


def layers(entries):
    return {"downloadBytes": sum(layer["size"] for layer in entries), "layers": entries}


def image(reference):
    def inspect(ref):
        return json.loads(subprocess.check_output(["docker", "buildx", "imagetools", "inspect", "--raw", ref]))

    manifest = inspect(reference)
    if "manifests" in manifest:
        digest, = [
            entry["digest"] for entry in manifest["manifests"]
            if entry["platform"]["os"] == "linux" and entry["platform"]["architecture"] == "amd64"
        ]
        manifest = inspect(reference.split("@")[0] + "@" + digest)
    return {"image": reference, **layers(manifest["layers"])}


def compare(current, previous):
    if previous is None:
        return {}
    delta = {key: size - previous[key] for key, size in current.items() if key.endswith("Bytes") and key in previous}
    if "layers" in current:
        cached = {layer["digest"] for layer in previous["layers"]}
        delta["newLayerBytes"] = sum(layer["size"] for layer in current["layers"] if layer["digest"] not in cached)
    return delta


def reports(directory):
    results = {}
    for path in Path(directory).rglob("*.json"):
        data = json.loads(path.read_text())
        target = data["target"]
        if target in results:
            raise ValueError(f"duplicate report for {target}")
        results[target] = data
    if not results:
        raise ValueError(f"missing footprint measurements in {directory}")
    return results


def report(current, baseline):
    before = reports(baseline)
    for target, data in sorted(reports(current).items()):
        previous = before.get(target)
        delta = compare(data, previous)
        version = f"{data['version']} ({data['commit']})"
        base = f"{previous['version']} ({previous['commit']})" if previous else "unavailable"
        print(f"### {target} · {version} · baseline {base}\n")
        print("| Metric | Bytes | Delta |\n| --- | ---: | ---: |")
        for key, value in data.items():
            if key.endswith("Bytes"):
                print(f"| {key} | {value:,} | {delta.get(key, '—')} |")
        if "newLayerBytes" in delta:
            print(f"| Layers absent from baseline | {delta['newLayerBytes']:,} | — |")
        print()


if __name__ == "__main__":
    command, target, source, *args = sys.argv[1:]
    if command == "compare":
        report(target, source)
        sys.exit()
    if command == "archive":
        measurement = archive(Path(source))
    elif command == "desktop":
        measurement = desktop(Path(source), Path(args[0]))
    elif command == "host":
        measurement = {"downloadBytes": Path(source).stat().st_size, **payload(Path(args[0]))}
    elif command == "image":
        measurement = image(source)
    else:
        raise ValueError(command)
    output = Path(os.environ["RUNNER_TEMP"]) / "footprints"
    output.mkdir(exist_ok=True)
    identity = {"target": target, "commit": os.environ["GITHUB_SHA"], "version": os.environ["GITHUB_REF_NAME"]}
    (output / f"{target}.json").write_text(json.dumps({**identity, **measurement}, indent=2) + "\n")
