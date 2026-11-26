"""Run the Unity metadata tools with path-safe arguments and strict JSON output."""
import json
import os
from pathlib import Path
import subprocess

from native_attempt import filesystem_path


def run_json(executable, arguments, expected_type=dict):
    arguments = [str(filesystem_path(arg)) if isinstance(arg, Path) else str(arg) for arg in arguments]
    result = subprocess.run([str(executable), *arguments], capture_output=True, timeout=90,
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    name = Path(executable).name
    if result.returncode:
        raw = result.stderr or b''
        try:
            detail = raw.decode('utf-8-sig')
        except UnicodeDecodeError:
            detail = raw.decode('oem' if os.name == 'nt' else 'utf-8', errors='replace')
        raise ValueError(f'{name} exited with code {result.returncode}: {detail.strip()[:1000] or "no diagnostic output"}')
    try:
        report = json.loads((result.stdout or b'').decode('utf-8-sig'))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f'{name} returned invalid UTF-8 JSON: {error}') from error
    if not isinstance(report, expected_type):
        raise ValueError(f'{name} returned an unexpected JSON report type: {type(report).__name__}')
    return report
