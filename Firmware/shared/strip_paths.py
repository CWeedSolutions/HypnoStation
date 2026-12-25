"""PlatformIO extra script that strips local filesystem paths from compiled firmware.

Adds -ffile-prefix-map / -fmacro-prefix-map entries so binaries produced on
Windows, macOS, or Linux do not embed local usernames or workspace directories.
"""

import os

Import("env")


def _norm_prefixes(raw_paths):
    seen = set()
    result = []
    for p in raw_paths:
        if not p:
            continue
        expanded = os.path.abspath(p)
        variants = [expanded]
        posix_variant = expanded.replace("\\", "/")
        if posix_variant != expanded:
            variants.append(posix_variant)
        for v in variants:
            trimmed = v.rstrip("/\\")
            if trimmed and trimmed not in seen:
                seen.add(trimmed)
                result.append(trimmed)
    return result


project_dir = env.get("PROJECT_DIR")
core_dir = env.get("CORE_DIR") or env.get("PLATFORMIO_CORE_DIR")
home_dir = os.path.expanduser("~")

prefix_maps = [
    (project_dir, "/src"),
    (core_dir, "/pio"),
    (home_dir, "/home"),
]

flags = []
for raw_path, replacement in prefix_maps:
    for prefix in _norm_prefixes([raw_path]):
        flags.append(f"-ffile-prefix-map={prefix}={replacement}")
        flags.append(f"-fmacro-prefix-map={prefix}={replacement}")

if flags:
    env.Append(CCFLAGS=flags)
