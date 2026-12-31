"""Writes the licence texts of everything linked into the native importers.

Run by build.sh, with the pinned toolchain and the crates it has just built.
A crate without a licence text fails the build, as its licence could not travel
with the executables.
"""

import html
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TARGET = "x86_64-unknown-linux-musl"
LICENCE_FILE = re.compile(r"^(?:licen[cs]e|copying|copyright|unlicense|notice)(?:[.-].*)?$", re.I)
# The C library the toolchain links; a toolchain with another needs its text.
MUSL = "1.2.3"


def output(*command: str) -> str:
    return subprocess.run(command, cwd=HERE, check=True, capture_output=True, text=True).stdout


def linked_crates() -> list[dict]:
    """The packages outside the workspace whose code ends up in an executable."""
    metadata = json.loads(
        output("cargo", "metadata", "--locked", "--format-version=1", f"--filter-platform={TARGET}")
    )
    packages = {package["id"]: package for package in metadata["packages"]}
    nodes = {node["id"]: node for node in metadata["resolve"]["nodes"]}
    own = set(metadata["workspace_members"])
    found, queue = set(own), list(own)
    while queue:
        for dependency in nodes[queue.pop()]["deps"]:
            package = packages[dependency["pkg"]]
            normal = any(kind["kind"] is None for kind in dependency["dep_kinds"])
            # A macro runs in the compiler and leaves nothing of itself behind.
            macro = any("proc-macro" in target["kind"] for target in package["targets"])
            if normal and not macro and package["id"] not in found:
                found.add(package["id"])
                queue.append(package["id"])
    crates = [packages[key] for key in found - own]
    return sorted(crates, key=lambda package: (package["name"], package["version"]))


def toolchain() -> list[tuple[str, str]]:
    """The parts of the pinned toolchain that are linked as well."""
    documents = Path(output("rustc", "--print", "sysroot").strip()) / "share/doc/rust"
    library = (documents / "COPYRIGHT-library.html").read_text(encoding="utf-8")
    library = html.unescape(re.sub(r"<[^>]+>", "", library))
    library = re.sub(r"[ \t]+\n", "\n", library)
    unwind = "\n".join(
        (documents / "licenses" / name).read_text(encoding="utf-8")
        for name in ("Apache-2.0.txt", "LLVM-exception.txt")
    )
    musl = (HERE / f"licences/musl-{MUSL}.txt").read_text(encoding="utf-8")
    return [
        ("The Rust Standard Library", re.sub(r"\n{3,}", "\n\n", library)),
        (f"musl {MUSL}", musl),
        ("LLVM libunwind (Apache-2.0 WITH LLVM-exception)", unwind),
    ]


def main() -> None:
    names: dict[str, list[str]] = {}
    for crate in linked_crates():
        label = f"{crate['name']} {crate['version']} ({crate['license']})"
        if not crate["license"]:
            sys.exit(f"{label} declares no licence")
        files = sorted(Path(crate["manifest_path"]).parent.iterdir())
        texts = [file for file in files if file.is_file() and LICENCE_FILE.match(file.name)]
        if not texts:
            sys.exit(f"{label} ships no licence text")
        for file in texts:
            names.setdefault(file.read_text(encoding="utf-8").strip(), []).append(label)
    for label, text in toolchain():
        names.setdefault(text.strip(), []).append(label)

    print("The native importers of OpenConditions (Apache-2.0) are linked with the software")
    print("below, each under its own licence, whose texts follow. One text stands once,")
    print("under everything that carries it.")
    for text, labels in names.items():
        print(f"\n{'=' * 78}\n" + "\n".join(labels) + f"\n{'-' * 78}\n\n{text}")


if __name__ == "__main__":
    main()
