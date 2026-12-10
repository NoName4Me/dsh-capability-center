#!/usr/bin/env python3
"""Opt-in Windows automation for local Microsoft Office and WPS installations."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any, Callable, Iterable

from office_tools import OfficeToolError, atomic_target, require_file, require_output


BACKENDS = ("auto", "builtin", "office", "wps")
CAPABILITIES = ("word", "excel", "presentation")
PROG_IDS = {
    "office": {
        "word": ["Word.Application"],
        "excel": ["Excel.Application"],
        "presentation": ["PowerPoint.Application"],
    },
    "wps": {
        "word": [
            "KWPS.Application",
            "WPS.Application",
            "Kingsoft.WPS.Application",
        ],
        "excel": [
            "KET.Application",
            "ET.Application",
            "Kingsoft.ET.Application",
        ],
        "presentation": [
            "KWPP.Application",
            "WPP.Application",
            "Kingsoft.WPP.Application",
        ],
    },
}
WPS_EXTENSIONS = {".wps", ".et", ".dps"}
OOXML_EXTENSIONS = {".docx", ".xlsx", ".pptx"}
EXPORT_EXTENSIONS = {
    "word": {".doc", ".docx", ".wps", ".rtf"},
    "excel": {".xls", ".xlsx", ".et"},
    "presentation": {".ppt", ".pptx", ".dps"},
}
CONVERT_TARGETS = {
    "word": ".docx",
    "excel": ".xlsx",
    "presentation": ".pptx",
}
OUTPUT_KINDS = {
    "docx-update-fields": "docx",
    "xlsx-recalculate": "xlsx",
    "export-pdf": "pdf",
    "convert-ooxml": "ooxml",
}


class OfficeNativeError(OfficeToolError):
    """A native Office route or automation error."""


def env_backend() -> str:
    return os.environ.get("CAPABILITY_CENTER_OFFICE_BACKEND", "auto").strip().lower()


def input_capability(path: Path) -> str:
    suffix = path.suffix.lower()
    matches = [
        capability
        for capability, extensions in EXPORT_EXTENSIONS.items()
        if suffix in extensions
    ]
    if len(matches) != 1:
        supported = sorted(
            extension
            for extensions in EXPORT_EXTENSIONS.values()
            for extension in extensions
        )
        raise OfficeNativeError(
            f"unsupported Office input format {suffix or '(none)'}; "
            f"expected one of {', '.join(supported)}"
        )
    return matches[0]


def reject_active_content(path: Path) -> None:
    """Reject files that ask Office to execute macros, ActiveX, or data links."""

    if path.suffix.lower() not in OOXML_EXTENSIONS:
        return
    if not zipfile.is_zipfile(path):
        raise OfficeNativeError(
            f"OOXML input is not a readable package (it may be encrypted): {path}"
        )
    try:
        with zipfile.ZipFile(path) as archive:
            bad = archive.testzip()
            if bad is not None:
                raise OfficeNativeError(f"OOXML package contains a corrupt entry: {bad}")
            for name in archive.namelist():
                normalized = name.replace("\\", "/").lower()
                if (
                    normalized.endswith("vbaproject.bin")
                    or "/activesheets/" in f"/{normalized}"
                    or "/activex/" in f"/{normalized}"
                    or "/externallinks/" in f"/{normalized}"
                ):
                    raise OfficeNativeError(
                        f"native Office automation refuses active or external content: {name}"
                    )
                if normalized.endswith(".rels"):
                    relationships = archive.read(name).lower()
                    if (
                        b"/externallink" in relationships
                        or b"externaldata" in relationships
                        or b"attachedtemplate" in relationships
                    ):
                        raise OfficeNativeError(
                            f"native Office automation refuses external data or templates: {name}"
                        )
    except zipfile.BadZipFile as error:
        raise OfficeNativeError(f"invalid OOXML package: {path}") from error


def backend_candidates(
    backend: str,
    capability: str,
    source: Path,
) -> list[str]:
    if backend not in BACKENDS:
        raise OfficeNativeError(
            f"unsupported backend {backend!r}; expected one of {', '.join(BACKENDS)}"
        )
    if capability not in CAPABILITIES:
        raise OfficeNativeError(f"unsupported Office capability: {capability}")
    if backend == "builtin":
        return []
    if backend in {"office", "wps"}:
        return [backend]
    preferred = "wps" if source.suffix.lower() in WPS_EXTENSIONS else "office"
    return [preferred, "office" if preferred == "wps" else "wps"]


def choose_backend(results: Iterable[dict[str, Any]]) -> dict[str, Any] | None:
    """Choose the first safely probed candidate in route order."""

    for result in results:
        if result.get("available") is True:
            return result
    return None


def powershell_executable() -> str:
    configured = os.environ.get("DSH_OFFICE_POWERSHELL", "").strip()
    candidates = [configured] if configured else ["powershell.exe", "pwsh.exe", "pwsh"]
    for candidate in candidates:
        resolved = shutil.which(candidate)
        if resolved:
            return resolved
    raise OfficeNativeError(
        "PowerShell is unavailable; install native Office automation normally requires "
        "Windows PowerShell 5.1 or PowerShell 7"
    )


def parse_json_output(stdout: str) -> dict[str, Any]:
    for line in reversed(stdout.splitlines()):
        value = line.strip()
        if not value.startswith("{"):
            continue
        try:
            parsed = json.loads(value)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            return parsed
    raise OfficeNativeError("PowerShell returned no valid JSON result")


def terminate_process_tree(process: subprocess.Popen[str]) -> None:
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    else:
        process.kill()
    try:
        process.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.communicate()


def run_powershell(
    payload: dict[str, Any],
    timeout: int,
    *,
    powershell: str | None = None,
) -> dict[str, Any]:
    script = Path(__file__).with_name("office_native.ps1")
    if not script.is_file():
        raise OfficeNativeError(f"native Office PowerShell helper is missing: {script}")
    executable = powershell or powershell_executable()
    with tempfile.TemporaryDirectory(prefix="dsh-office-native-") as temporary:
        payload_path = Path(temporary) / "payload.json"
        payload_path.write_text(
            json.dumps(payload, ensure_ascii=False),
            encoding="utf-8",
        )
        process = subprocess.Popen(
            [
                executable,
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(script),
                "-PayloadPath",
                str(payload_path),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=(
                subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
            ),
        )
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired as error:
            terminate_process_tree(process)
            raise OfficeNativeError(
                f"native Office operation exceeded the {timeout}s timeout"
            ) from error
        if process.returncode != 0:
            detail = stderr.strip() or stdout.strip() or "unknown PowerShell error"
            raise OfficeNativeError(f"native Office operation failed: {detail}")
        return parse_json_output(stdout)


def probe_candidates(
    capability: str,
    candidates: list[str],
    timeout: int,
    *,
    runner: Callable[..., dict[str, Any]] = run_powershell,
) -> list[dict[str, Any]]:
    requests = [
        {"backend": backend, "progIds": PROG_IDS[backend][capability]}
        for backend in candidates
    ]
    result = runner(
        {
            "action": "probe",
            "capability": capability,
            "candidates": requests,
        },
        timeout,
    )
    values = result.get("results")
    if not isinstance(values, list):
        raise OfficeNativeError("native probe returned an invalid result")
    order = {value: index for index, value in enumerate(candidates)}
    return sorted(
        (value for value in values if isinstance(value, dict)),
        key=lambda value: order.get(value.get("backend"), len(order)),
    )


def validate_output(path: Path, kind: str) -> None:
    if not path.is_file() or path.stat().st_size == 0:
        raise OfficeNativeError(f"native application did not create a usable output: {path}")
    if kind == "pdf":
        with path.open("rb") as handle:
            if handle.read(5) != b"%PDF-":
                raise OfficeNativeError(f"native application did not create a valid PDF: {path}")
        return
    if not zipfile.is_zipfile(path):
        raise OfficeNativeError(f"native application did not create a valid {kind}: {path}")
    required = {
        "docx": "word/document.xml",
        "xlsx": "xl/workbook.xml",
        "pptx": "ppt/presentation.xml",
    }.get(kind)
    if required is None:
        raise OfficeNativeError(f"unsupported output validation kind: {kind}")
    with zipfile.ZipFile(path) as archive:
        if required not in archive.namelist() or archive.testzip() is not None:
            raise OfficeNativeError(
                f"native application did not create a valid {kind}: {path}"
            )


def execute_native(
    task: str,
    source_value: str,
    output_value: str,
    *,
    backend: str = "auto",
    timeout: int = 90,
    runner: Callable[..., dict[str, Any]] = run_powershell,
) -> dict[str, Any]:
    source = require_file(source_value, "Office input")
    target = require_output(output_value, [source])
    capability = input_capability(source)
    if task == "convert-ooxml":
        expected_output_suffix = CONVERT_TARGETS[capability]
        output_kind = expected_output_suffix.lstrip(".")
    else:
        output_kind = OUTPUT_KINDS[task]
        expected_output_suffix = {
            "docx-update-fields": ".docx",
            "xlsx-recalculate": ".xlsx",
            "export-pdf": ".pdf",
        }[task]
    if target.suffix.lower() != expected_output_suffix:
        raise OfficeNativeError(
            f"{task} output must use the {expected_output_suffix} extension"
        )
    if task == "docx-update-fields" and capability != "word":
        raise OfficeNativeError("docx update-fields requires a Word document")
    if task == "xlsx-recalculate" and capability != "excel":
        raise OfficeNativeError("xlsx recalculate requires an Excel workbook")
    if task == "docx-update-fields" and source.suffix.lower() not in {".doc", ".docx", ".wps"}:
        raise OfficeNativeError("docx update-fields requires a Word-compatible input")
    if task == "xlsx-recalculate" and source.suffix.lower() not in {".xls", ".xlsx", ".et"}:
        raise OfficeNativeError("xlsx recalculate requires an Excel-compatible input")
    if backend == "builtin":
        raise OfficeNativeError(
            "the builtin backend is handled by DSH office-docx, office-xlsx, "
            "office-render, office-recalculate, and office-export-pdf"
        )
    if source.suffix.lower() in OOXML_EXTENSIONS:
        reject_active_content(source)
    if sys.platform != "win32":
        raise OfficeNativeError(
            "Microsoft Office/WPS native automation is available only in a Windows user session"
        )

    candidates = backend_candidates(backend, capability, source)
    probe_results = probe_candidates(capability, candidates, timeout, runner=runner)
    selected = choose_backend(probe_results)
    if selected is None:
        details = "; ".join(
            f"{value.get('backend', 'unknown')}: {value.get('error') or 'unavailable'}"
            for value in probe_results
        )
        raise OfficeNativeError(
            f"no safely automatable {capability} backend is available ({details})"
        )

    selected_backend = str(selected["backend"])
    with tempfile.TemporaryDirectory(
        prefix="dsh-office-native-copy-",
        dir=target.parent,
    ) as temporary:
        temporary_root = Path(temporary)
        copied_input = temporary_root / f"input{source.suffix.lower()}"
        shutil.copy2(source, copied_input)

        def invoke(path: Path) -> None:
            path.unlink(missing_ok=True)
            result = runner(
                {
                    "action": task,
                    "backend": selected_backend,
                    "capability": capability,
                    "progId": selected.get("progId"),
                    "input": str(copied_input),
                    "output": str(path),
                },
                timeout,
            )
            try:
                validate_output(path, output_kind)
            except Exception:
                path.unlink(missing_ok=True)
                raise
            invoke.native_result = result  # type: ignore[attr-defined]

        invoke.native_result = {}  # type: ignore[attr-defined]
        atomic_target(target, invoke, target.suffix)
        result = invoke.native_result  # type: ignore[attr-defined]

    return {
        "operation": task,
        "backend": selected_backend,
        "applicationVersion": selected.get("version"),
        "capability": capability,
        "output": str(target),
        "automationVerifiedOnThisHost": False,
        "native": result,
    }


def compare_native(
    left_value: str,
    right_value: str,
    output_value: str,
    *,
    backend: str = "office",
    author: str = "Compare",
    timeout: int = 180,
    runner: Callable[..., dict[str, Any]] = run_powershell,
) -> dict[str, Any]:
    """Compare two Word documents with the application's own CompareDocuments engine.

    Only an explicitly chosen backend is used. Microsoft Word documents this API;
    WPS support for it is unverified, so WPS is never selected implicitly.
    """
    if backend not in {"office", "wps"}:
        raise OfficeNativeError("native compare backend must be 'office' or 'wps'")
    left = require_file(left_value, "left Word input")
    right = require_file(right_value, "right Word input")
    target = require_output(output_value, [left, right])
    if target.suffix.lower() != ".docx":
        raise OfficeNativeError("compare output must use the .docx extension")
    for source in (left, right):
        if input_capability(source) != "word":
            raise OfficeNativeError(f"compare requires Word documents: {source}")
        reject_active_content(source)
    if sys.platform != "win32":
        raise OfficeNativeError(
            "Microsoft Office/WPS native automation is available only in a Windows user session"
        )
    probe_results = probe_candidates("word", [backend], timeout, runner=runner)
    selected = choose_backend(probe_results)
    if selected is None:
        details = "; ".join(str(value.get("error") or "unavailable") for value in probe_results)
        raise OfficeNativeError(f"{backend} Word automation is unavailable ({details})")

    with tempfile.TemporaryDirectory(prefix="dsh-office-compare-", dir=target.parent) as temporary:
        temporary_root = Path(temporary)
        left_copy = temporary_root / f"original{left.suffix.lower()}"
        right_copy = temporary_root / f"revised{right.suffix.lower()}"
        shutil.copy2(left, left_copy)
        shutil.copy2(right, right_copy)

        def invoke(path: Path) -> None:
            path.unlink(missing_ok=True)
            result = runner(
                {
                    "action": "docx-compare",
                    "backend": backend,
                    "capability": "word",
                    "progId": selected.get("progId"),
                    "input": str(left_copy),
                    "revised": str(right_copy),
                    "author": author,
                    "output": str(path),
                },
                timeout,
            )
            try:
                validate_output(path, "docx")
            except Exception:
                path.unlink(missing_ok=True)
                raise
            invoke.native_result = result  # type: ignore[attr-defined]

        invoke.native_result = {}  # type: ignore[attr-defined]
        atomic_target(target, invoke, ".docx")

    return {
        "operation": "docx-compare",
        "engine": f"native-{backend}",
        "applicationVersion": selected.get("version"),
        "output": str(target),
        "automationVerifiedOnThisHost": False,
        "native": invoke.native_result,  # type: ignore[attr-defined]
    }


def probe_backends(
    backend: str = "auto",
    capability: str | None = None,
    *,
    timeout: int = 45,
    runner: Callable[..., dict[str, Any]] = run_powershell,
) -> dict[str, Any]:
    if backend not in BACKENDS:
        raise OfficeNativeError(
            f"unsupported backend {backend!r}; expected one of {', '.join(BACKENDS)}"
        )
    if backend == "builtin":
        return {
            "mode": "builtin",
            "available": True,
            "automationVerifiedOnThisHost": False,
            "message": "Use DSH bundled Office skills and conversion/recalculation engines.",
        }
    if sys.platform != "win32":
        return {
            "mode": backend,
            "available": False,
            "automationVerifiedOnThisHost": False,
            "message": "Native Microsoft Office/WPS automation requires Windows.",
        }
    selected_capabilities = (
        [capability] if capability is not None else list(CAPABILITIES)
    )
    for selected in selected_capabilities:
        if selected not in CAPABILITIES:
            raise OfficeNativeError(f"unsupported Office capability: {selected}")
    backend_names = ["office", "wps"] if backend == "auto" else [backend]
    results = []
    for selected in selected_capabilities:
        results.extend(
            probe_candidates(selected, backend_names, timeout, runner=runner)
        )
    return {
        "mode": backend,
        "available": any(value.get("available") is True for value in results),
        "automationVerifiedOnThisHost": False,
        "results": results,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Probe and use local Microsoft Office or WPS on Windows."
    )
    commands = parser.add_subparsers(dest="command", required=True)

    probe = commands.add_parser("probe")
    probe.add_argument("--backend", choices=BACKENDS, default=env_backend())
    probe.add_argument("--capability", choices=CAPABILITIES)
    probe.add_argument("--timeout", type=int, default=45)

    docx = commands.add_parser("docx")
    docx_commands = docx.add_subparsers(dest="docx_command", required=True)
    fields = docx_commands.add_parser("update-fields")
    fields.add_argument("--input", required=True)
    fields.add_argument("--output", required=True)
    fields.add_argument("--backend", choices=BACKENDS, default=env_backend())
    fields.add_argument("--timeout", type=int, default=90)

    xlsx = commands.add_parser("xlsx")
    xlsx_commands = xlsx.add_subparsers(dest="xlsx_command", required=True)
    recalculate = xlsx_commands.add_parser("recalculate")
    recalculate.add_argument("--input", required=True)
    recalculate.add_argument("--output", required=True)
    recalculate.add_argument("--backend", choices=BACKENDS, default=env_backend())
    recalculate.add_argument("--timeout", type=int, default=90)

    export = commands.add_parser("export")
    export_commands = export.add_subparsers(dest="export_command", required=True)
    pdf = export_commands.add_parser("pdf")
    pdf.add_argument("--input", required=True)
    pdf.add_argument("--output", required=True)
    pdf.add_argument("--backend", choices=BACKENDS, default=env_backend())
    pdf.add_argument("--timeout", type=int, default=90)

    convert = commands.add_parser("convert")
    convert.add_argument("--input", required=True)
    convert.add_argument("--output", required=True)
    convert.add_argument("--backend", choices=BACKENDS, default=env_backend())
    convert.add_argument("--timeout", type=int, default=90)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "probe":
            result = probe_backends(
                args.backend,
                args.capability,
                timeout=args.timeout,
            )
        elif args.command == "docx":
            result = execute_native(
                "docx-update-fields",
                args.input,
                args.output,
                backend=args.backend,
                timeout=args.timeout,
            )
        elif args.command == "xlsx":
            result = execute_native(
                "xlsx-recalculate",
                args.input,
                args.output,
                backend=args.backend,
                timeout=args.timeout,
            )
        elif args.command == "convert":
            result = execute_native(
                "convert-ooxml",
                args.input,
                args.output,
                backend=args.backend,
                timeout=args.timeout,
            )
        else:
            result = execute_native(
                "export-pdf",
                args.input,
                args.output,
                backend=args.backend,
                timeout=args.timeout,
            )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (OfficeNativeError, FileNotFoundError, ValueError) as error:
        print(f"office-native: {error}", file=sys.stderr)
        return 2 if args.backend == "builtin" else 3


if __name__ == "__main__":
    raise SystemExit(main())
