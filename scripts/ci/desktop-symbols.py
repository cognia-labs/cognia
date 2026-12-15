"""Match the release's final packaged binary to the compiler's symbols."""
import json
import mmap
import os
import plistlib
import re
import subprocess
import sys
import tarfile
import uuid
from pathlib import Path


def mac_uuid(path):
    output = subprocess.check_output(["xcrun", "dwarfdump", "--uuid", path], text=True)
    return re.search(r"UUID: ([A-F0-9-]+)", output).group(1)


def build_id(path):
    output = subprocess.check_output(["readelf", "-n", path], text=True)
    return re.search(r"Build ID: ([a-f0-9]+)", output).group(1)


def pdb_id(binary, symbols):
    # CodeView RSDS records carry the same GUID as stream 1 of the PDB.
    with binary.open("rb") as exe, symbols.open("rb") as pdb:
        with mmap.mmap(exe.fileno(), 0, access=mmap.ACCESS_READ) as image, mmap.mmap(
            pdb.fileno(), 0, access=mmap.ACCESS_READ
        ) as data:
            for record in re.finditer(rb"RSDS(.{16}).{4}[^\0]*cognia_next(?:-[0-9a-f]+)?\.pdb\0", image, re.S | re.I):
                if data.find(record[1]) >= 0:
                    return str(uuid.UUID(bytes_le=record[1]))
    raise ValueError("packaged binary has no matching PDB")


def prepare_linux(binary, symbols):
    # Extract before Tauri signs the bundle. Keep the Cargo cache intact by
    # replacing the linked output instead of mutating a hard-linked deps file.
    subprocess.run(["objcopy", "--only-keep-debug", binary, symbols], check=True)
    stripped = binary.with_suffix(".stripped")
    subprocess.run(["strip", "--strip-all", "-o", stripped, binary], check=True)
    stripped.replace(binary)


def collect(target, temp):
    release = Path("target") / target / "release"
    bundle = release / "bundle"
    unpacked = temp / "installed"
    if target.endswith("-apple-darwin"):
        unpacked, = (bundle / "macos").glob("*.app")
        with (unpacked / "Contents/Info.plist").open("rb") as info:
            name = plistlib.load(info)["CFBundleExecutable"]
        symbols = release / "cognia-next.dSYM"
        identity = mac_uuid(unpacked / "Contents/MacOS" / name)
        if identity != mac_uuid(symbols):
            raise ValueError("bundle and dSYM UUIDs differ")
    elif target.endswith("-windows-msvc"):
        installer, = (bundle / "msi").glob("*.msi")
        subprocess.run(["msiexec.exe", "/a", installer.resolve(), "/qn", f"TARGETDIR={unpacked}"], check=True)
        # Administrative extraction also writes a copy of the MSI. Only
        # measure the installed application subtree.
        binary, = unpacked.rglob("cognia-next.exe")
        unpacked = binary.parent
        symbols = release / "cognia_next.pdb"
        identity = pdb_id(binary, symbols)
    else:
        installer, = (bundle / "deb").glob("*.deb")
        subprocess.run(["dpkg-deb", "--extract", installer, unpacked], check=True)
        symbols = temp / "cognia-next.debug"
        identity = build_id(unpacked / "usr/bin/cognia-next")
        if identity != build_id(symbols):
            raise ValueError("deb and debug build IDs differ")
    metadata = temp / "identity.json"
    metadata.write_text(json.dumps({"commit": os.environ["GITHUB_SHA"], "target": target, "id": identity}))
    with tarfile.open(temp / "desktop-symbols.tar.gz", "w:gz") as output:
        for path in (symbols, metadata):
            # Cargo links the top-level dSYM to deps/<hashed-name>.dSYM.
            output.add(path.resolve(), arcname=path.name)
    subprocess.run([sys.executable, "scripts/ci/report/footprint.py", "desktop", target, bundle, unpacked], check=True)


if __name__ == "__main__":
    temp = Path(os.environ["RUNNER_TEMP"])
    if sys.argv[1] == "split":
        binary = Path("target") / os.environ["TAURI_ENV_TARGET_TRIPLE"] / "release/cognia-next"
        prepare_linux(binary, temp / "cognia-next.debug")
    else:
        collect(sys.argv[1], temp)
