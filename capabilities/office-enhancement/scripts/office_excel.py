#!/usr/bin/env python3
"""Financial-grade Excel audit, style-preserving split, and visual reconciliation."""

from __future__ import annotations

import copy
import json
import os
import re
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from office_tools import (
    FormulaValue,
    OfficeToolError,
    _key,
    _records,
    _safe_sheet_filename,
    atomic_target,
    require_file,
    require_output,
)

EXCEL_ERRORS = {"#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!"}
NUMERIC_STRING_RE = re.compile(r"^\s*[+-]?(?:¥|￥|\$)?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*%?\s*$")
TOTAL_LABEL_RE = re.compile(r"^(?:总计|合计|汇总|total|grand\s+total)[\s:：]*$", re.IGNORECASE)
SUBTOTAL_LABEL_RE = re.compile(r"^(?:小计|subtotal)[\s:：]*$", re.IGNORECASE)
NON_ADDITIVE_HEADER_RE = re.compile(
    r"率|比例|占比|单价|价格|均价|平均|序号|编号|日期|年份|%|rate|ratio|percent|price|average|avg|\bno\b|\bid\b|date|year",
    re.IGNORECASE,
)


def _to_decimal(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        try:
            return Decimal(str(value))
        except InvalidOperation:
            return None
    return None


def _looks_like_numeric_text(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    stripped = value.strip()
    if not stripped or stripped.startswith("="):
        return False
    # Exclude long digit IDs (e.g. 11+ digits without commas/decimals such as phone/ID/account)
    if stripped.isdigit() and len(stripped) >= 11:
        return False
    # Exclude zero-padded codes like "00123"
    if stripped.isdigit() and len(stripped) > 1 and stripped.startswith("0"):
        return False
    return NUMERIC_STRING_RE.match(stripped) is not None


def _detect_effective_headers(
    ws: Any,
    max_scan_rows: int = 15,
) -> tuple[int, list[str]]:
    """Detect effective header row and project multi-row merged headers cleanly."""
    max_row = min(ws.max_row or 0, max_scan_rows)
    max_col = ws.max_column or 0
    if max_row == 0 or max_col == 0:
        return 0, []

    grid: list[list[Any]] = [
        [ws.cell(r, c).value for c in range(1, max_col + 1)]
        for r in range(1, max_row + 1)
    ]
    # Project merged cells inside the top scan window
    for merged in ws.merged_cells.ranges:
        if merged.min_row > max_row:
            continue
        top_left = ws.cell(merged.min_row, merged.min_col).value
        for r in range(merged.min_row, min(merged.max_row, max_row) + 1):
            for c in range(merged.min_col, min(merged.max_col, max_col) + 1):
                if grid[r - 1][c - 1] is None:
                    grid[r - 1][c - 1] = top_left

    # Choose the row with highest non-empty string coverage as main header row
    best_row_idx = 0
    best_score = -1
    for idx, row in enumerate(grid):
        non_empty = [v for v in row if v is not None and str(v).strip() != ""]
        str_count = sum(1 for v in non_empty if isinstance(v, str))
        unique_count = len({str(v).strip() for v in non_empty})
        # Prefer rows with multiple distinct text column labels over single-cell banner titles
        score = str_count * 2 + unique_count * 3 if unique_count >= 2 else str_count
        if score > best_score:
            best_score = score
            best_row_idx = idx

    # If the row immediately above has multi-column merged parent headers, combine them
    headers: list[str] = []
    parent_row = grid[best_row_idx - 1] if best_row_idx > 0 else None
    parent_has_groups = False
    if parent_row is not None:
        parent_vals = [str(v).strip() for v in parent_row if v is not None and str(v).strip()]
        # Multi-level header typically has >= 2 distinct non-empty values (not a single title spanning all cols)
        if len(set(parent_vals)) >= 2:
            parent_has_groups = True

    for col_idx in range(max_col):
        val = grid[best_row_idx][col_idx]
        leaf = str(val).strip() if val is not None else ""
        if parent_has_groups and parent_row is not None:
            p_val = parent_row[col_idx]
            parent = str(p_val).strip() if p_val is not None else ""
            if parent and leaf and parent != leaf:
                headers.append(f"{parent}/{leaf}")
                continue
            if parent and not leaf:
                headers.append(parent)
                continue
        headers.append(leaf or f"Column_{col_idx + 1}")
    return best_row_idx + 1, headers


def excel_audit(
    input_path: str,
    *,
    sheet: str | None = None,
    output: str | None = None,
) -> dict[str, Any]:
    """Inspect workbook structure, formula errors, numeric text, hidden items, and total cross-footing."""
    from openpyxl import load_workbook
    from openpyxl.utils import get_column_letter

    source = require_file(input_path, "XLSX input")
    target = require_output(output, [source]) if output else None

    wb_formulas = load_workbook(source, data_only=False, read_only=False)
    wb_values = load_workbook(source, data_only=True, read_only=False)
    try:
        if sheet is not None:
            if sheet not in wb_formulas.sheetnames:
                raise OfficeToolError(f"sheet does not exist: {sheet}")
            sheet_names = [sheet]
        else:
            sheet_names = list(wb_formulas.sheetnames)

        sheet_reports: list[dict[str, Any]] = []
        total_issues = 0

        for name in sheet_names:
            ws_f = wb_formulas[name]
            ws_v = wb_values[name]
            max_row = ws_f.max_row or 0
            max_col = ws_f.max_column or 0
            header_row, headers = _detect_effective_headers(ws_f)

            hidden_rows = sorted(
                row_idx
                for row_idx, dim in ws_f.row_dimensions.items()
                if dim.hidden
            )
            hidden_cols = sorted(
                col_key
                for col_key, dim in ws_f.column_dimensions.items()
                if dim.hidden
            )

            formula_count = 0
            formula_errors: list[dict[str, Any]] = []
            uncached_formulas: list[str] = []
            numeric_text_cells: list[dict[str, Any]] = []
            total_mismatches: list[dict[str, Any]] = []

            # Pre-scan which columns actually contain numeric values (to avoid flagging pure text ID columns like "1", "2")
            numeric_columns_present: set[int] = set()
            for r in range(header_row + 1, max_row + 1):
                for c in range(1, max_col + 1):
                    if _to_decimal(ws_v.cell(r, c).value) is not None:
                        numeric_columns_present.add(c)

            # Columns whose header marks them as non-additive (rates, unit prices, serial numbers)
            # are never summed against a total row.
            non_additive = {
                c
                for c in range(1, max_col + 1)
                if c - 1 < len(headers) and NON_ADDITIVE_HEADER_RE.search(headers[c - 1])
            }
            # Block sums restart after each subtotal; running sums restart after each total.
            block_sums: dict[int, Decimal] = {}
            block_counts: dict[int, int] = {}
            grand_sums: dict[int, Decimal] = {}
            grand_counts: dict[int, int] = {}

            for r in range(1, max_row + 1):
                first_labels = [
                    str(ws_v.cell(r, c).value).strip()
                    for c in range(1, min(3, max_col + 1))
                    if ws_v.cell(r, c).value is not None
                ]
                total_kind = None
                if r > header_row:
                    for label in first_labels:
                        if SUBTOTAL_LABEL_RE.match(label):
                            total_kind = "subtotal"
                            break
                        if TOTAL_LABEL_RE.match(label):
                            total_kind = "total"
                            break

                for c in range(1, max_col + 1):
                    cell_f = ws_f.cell(r, c)
                    cell_v = ws_v.cell(r, c)
                    coord = f"{get_column_letter(c)}{r}"
                    raw_f = cell_f.value
                    raw_v = cell_v.value

                    is_formula = cell_f.data_type == "f" or (
                        isinstance(raw_f, str) and raw_f.startswith("=")
                    )
                    if is_formula:
                        formula_count += 1
                        if raw_v is None:
                            if len(uncached_formulas) < 50:
                                uncached_formulas.append(coord)

                    if isinstance(raw_v, str) and raw_v.strip() in EXCEL_ERRORS:
                        if len(formula_errors) < 50:
                            formula_errors.append(
                                {
                                    "cell": coord,
                                    "error": raw_v.strip(),
                                    "formula": str(raw_f) if is_formula else None,
                                }
                            )
                    elif isinstance(raw_f, str) and raw_f.strip() in EXCEL_ERRORS:
                        if len(formula_errors) < 50:
                            formula_errors.append(
                                {"cell": coord, "error": raw_f.strip(), "formula": None}
                            )

                    if (
                        r > header_row
                        and not is_formula
                        and _looks_like_numeric_text(raw_v)
                        and (
                            c in numeric_columns_present
                            or any(ch in str(raw_v) for ch in (".", ",", "%", "¥", "￥", "$"))
                        )
                    ):
                        if len(numeric_text_cells) < 50:
                            numeric_text_cells.append(
                                {
                                    "cell": coord,
                                    "column": headers[c - 1] if c - 1 < len(headers) else coord,
                                    "value": raw_v,
                                }
                            )

                    if r > header_row and c not in non_additive:
                        num = _to_decimal(raw_v)
                        if total_kind is not None:
                            sums, counts = (
                                (block_sums, block_counts)
                                if total_kind == "subtotal"
                                else (grand_sums, grand_counts)
                            )
                            if num is not None and counts.get(c, 0) > 0:
                                expected = sums.get(c, Decimal(0))
                                if abs(num - expected) > Decimal("0.01"):
                                    total_mismatches.append(
                                        {
                                            "cell": coord,
                                            "column": headers[c - 1]
                                            if c - 1 < len(headers)
                                            else get_column_letter(c),
                                            "rowKind": total_kind,
                                            "reported": str(num),
                                            "computedSum": str(expected),
                                            "difference": str(num - expected),
                                            "isFormula": is_formula,
                                        }
                                    )
                        elif num is not None:
                            for sums, counts in ((block_sums, block_counts), (grand_sums, grand_counts)):
                                sums[c] = sums.get(c, Decimal(0)) + num
                                counts[c] = counts.get(c, 0) + 1

                if total_kind is not None:
                    block_sums.clear()
                    block_counts.clear()
                    if total_kind == "total":
                        grand_sums.clear()
                        grand_counts.clear()

            issue_count = (
                len(formula_errors)
                + len(numeric_text_cells)
                + len(total_mismatches)
            )
            total_issues += issue_count
            sheet_reports.append(
                {
                    "sheet": name,
                    "rows": max_row,
                    "columns": max_col,
                    "detectedHeaderRow": header_row,
                    "headers": headers,
                    "mergedCellsCount": len(ws_f.merged_cells.ranges),
                    "hiddenRowsCount": len(hidden_rows),
                    "hiddenRowsSample": hidden_rows[:20],
                    "hiddenColumnsCount": len(hidden_cols),
                    "hiddenColumnsSample": hidden_cols[:20],
                    "formulaCount": formula_count,
                    "uncachedFormulaCount": len(uncached_formulas),
                    "uncachedFormulasSample": uncached_formulas[:20],
                    "formulaErrors": formula_errors,
                    "numericTextCells": numeric_text_cells,
                    "totalMismatches": total_mismatches,
                    "totalCheckSkippedColumns": [
                        headers[c - 1] for c in sorted(non_additive) if c - 1 < len(headers)
                    ],
                    "issueCount": issue_count,
                }
            )
    finally:
        wb_formulas.close()
        wb_values.close()

    result: dict[str, Any] = {
        "operation": "xlsx-audit",
        "input": str(source),
        "sheetsAudited": len(sheet_reports),
        "totalIssues": total_issues,
        "status": "clean" if total_issues == 0 else "issues-found",
        "sheets": sheet_reports,
    }
    if target is not None:
        atomic_target(
            target,
            lambda path: path.write_text(
                json.dumps(result, ensure_ascii=False, indent=2),
                encoding="utf-8",
            ),
            ".json",
        )
        result["output"] = str(target)
    return result


def _copy_cell_style(src: Any, dst: Any) -> None:
    if src.has_style:
        dst.font = copy.copy(src.font)
        dst.fill = copy.copy(src.fill)
        dst.border = copy.copy(src.border)
        dst.alignment = copy.copy(src.alignment)
        dst.number_format = src.number_format
        dst.protection = copy.copy(src.protection)


def excel_split_by_column(
    input_path: str,
    column: str,
    output_dir: str,
    *,
    sheet: str | None = None,
    header_row: int = 1,
    mode: str = "values",
    allow_formula_shift: bool = False,
) -> dict[str, Any]:
    """Split a workbook into multiple styled workbooks grouped by a column value."""
    from openpyxl import Workbook, load_workbook
    from openpyxl.utils import get_column_letter

    if mode not in {"values", "formulas"}:
        raise OfficeToolError("mode must be 'values' or 'formulas'")
    if mode == "formulas" and not allow_formula_shift:
        raise OfficeToolError(
            "formula-mode split moves rows; pass --allow-formula-shift only "
            "after confirming relative formula references may need correction"
        )
    source = require_file(input_path, "XLSX input")
    if header_row < 1:
        raise OfficeToolError("header-row must be >= 1")

    wb_style = load_workbook(source, data_only=False, read_only=False)
    wb_values = (
        load_workbook(source, data_only=True, read_only=False)
        if mode == "values"
        else None
    )
    try:
        sheet_name = sheet or wb_style.sheetnames[0]
        if sheet_name not in wb_style.sheetnames:
            raise OfficeToolError(f"sheet does not exist: {sheet_name}")
        ws_src = wb_style[sheet_name]
        ws_val = wb_values[sheet_name] if wb_values is not None else ws_src

        max_row = ws_src.max_row or 0
        max_col = ws_src.max_column or 0
        if max_row < header_row:
            raise OfficeToolError(f"sheet has fewer than {header_row} rows")

        header_cells = [
            str(ws_val.cell(header_row, c).value).strip()
            if ws_val.cell(header_row, c).value is not None
            else ""
            for c in range(1, max_col + 1)
        ]
        matches = [
            idx + 1 for idx, name in enumerate(header_cells) if name == column.strip()
        ]
        if not matches:
            raise OfficeToolError(
                f"column '{column}' was not found in row {header_row} of sheet '{sheet_name}'"
            )
        if len(matches) > 1:
            raise OfficeToolError(
                f"column '{column}' appears multiple times in row {header_row}"
            )
        group_col = matches[0]

        groups: dict[str, list[int]] = {}
        skipped_rows: list[dict[str, Any]] = []
        for r in range(header_row + 1, max_row + 1):
            row_values = [ws_val.cell(r, c).value for c in range(1, max_col + 1)]
            if not any(v is not None and str(v).strip() != "" for v in row_values):
                continue
            raw_group = ws_val.cell(r, group_col).value
            if raw_group is None or str(raw_group).strip() == "":
                # Total/subtotal rows or rows without a group value are reported, never guessed into a file.
                labels = [str(v).strip() for v in row_values[:2] if v is not None]
                kind = (
                    "total-row"
                    if any(TOTAL_LABEL_RE.match(x) or SUBTOTAL_LABEL_RE.match(x) for x in labels)
                    else "empty-group-value"
                )
                skipped_rows.append({"row": r, "reason": kind})
                continue
            groups.setdefault(str(raw_group).strip(), []).append(r)

        if not groups:
            raise OfficeToolError("sheet contains no data rows below header-row")

        destination = Path(output_dir).expanduser().resolve()
        planned: list[tuple[str, list[int], Path]] = []
        seen_paths: set[Path] = set()
        for label, row_indices in groups.items():
            out_path = destination / f"{source.stem}-{_safe_sheet_filename(label)}.xlsx"
            resolved = out_path.resolve()
            if resolved in seen_paths:
                raise OfficeToolError(
                    f"split output filename collision for group '{label}': {out_path.name}"
                )
            if resolved == source:
                raise OfficeToolError("split output must differ from the input")
            if os.path.lexists(out_path):
                raise OfficeToolError(f"refusing to overwrite existing output: {out_path}")
            seen_paths.add(resolved)
            planned.append((label, row_indices, out_path))

        destination.mkdir(parents=True, exist_ok=True)
        group_counts: dict[str, int] = {}
        outputs: list[str] = []

        for label, row_indices, out_path in planned:
            out_wb = Workbook()
            out_ws = out_wb.active
            out_ws.title = sheet_name[:31] or "Sheet1"

            # Copy column widths and page setup
            for c in range(1, max_col + 1):
                col_letter = get_column_letter(c)
                src_dim = ws_src.column_dimensions.get(col_letter)
                if src_dim is not None and src_dim.width is not None:
                    out_ws.column_dimensions[col_letter].width = src_dim.width
            if ws_src.freeze_panes:
                out_ws.freeze_panes = ws_src.freeze_panes
            out_ws.page_setup.orientation = ws_src.page_setup.orientation
            out_ws.page_setup.paperSize = ws_src.page_setup.paperSize

            # Copy header rows 1..header_row with styles & row heights
            for r in range(1, header_row + 1):
                src_rdim = ws_src.row_dimensions.get(r)
                if src_rdim is not None and src_rdim.height is not None:
                    out_ws.row_dimensions[r].height = src_rdim.height
                for c in range(1, max_col + 1):
                    src_cell = ws_src.cell(r, c)
                    val_cell = ws_val.cell(r, c)
                    dst_cell = out_ws.cell(r, c)
                    dst_cell.value = val_cell.value if mode == "values" else src_cell.value
                    _copy_cell_style(src_cell, dst_cell)

            # Copy merged cell ranges within header rows
            for merged in ws_src.merged_cells.ranges:
                if merged.max_row <= header_row:
                    out_ws.merge_cells(str(merged))

            # Copy grouped data rows with full styles
            for dst_r, src_r in enumerate(row_indices, header_row + 1):
                src_rdim = ws_src.row_dimensions.get(src_r)
                if src_rdim is not None and src_rdim.height is not None:
                    out_ws.row_dimensions[dst_r].height = src_rdim.height
                for c in range(1, max_col + 1):
                    src_cell = ws_src.cell(src_r, c)
                    val_cell = ws_val.cell(src_r, c)
                    dst_cell = out_ws.cell(dst_r, c)
                    value = val_cell.value if mode == "values" else src_cell.value
                    dst_cell.value = value
                    if mode == "values" and isinstance(value, str) and value.startswith("="):
                        dst_cell.data_type = "s"
                    _copy_cell_style(src_cell, dst_cell)

            def write(path: Path, wb: Any = out_wb) -> None:
                wb.save(str(path))

            try:
                atomic_target(out_path, write, ".xlsx")
            finally:
                out_wb.close()
            group_counts[label] = len(row_indices)
            outputs.append(str(out_path))
    finally:
        wb_style.close()
        if wb_values is not None:
            wb_values.close()

    return {
        "operation": "xlsx-split-by-column",
        "sheet": sheet_name,
        "column": column.strip(),
        "headerRow": header_row,
        "mode": mode,
        "groupCount": len(group_counts),
        "groups": group_counts,
        "skippedRows": skipped_rows,
        "notCopied": [
            "merged cells below the header",
            "conditional formatting",
            "data validation",
            "charts and images",
            "print titles, print area and margins",
        ],
        "outputs": outputs,
    }


def excel_reconcile(
    left_path: str,
    right_path: str,
    output: str,
    keys: str,
    *,
    mode: str = "values",
    left_sheet: str | None = None,
    right_sheet: str | None = None,
    numeric_columns: str | None = None,
    tolerance: float = 0.005,
) -> dict[str, Any]:
    """Produce a styled 3-sheet executive reconciliation workbook (Summary, Visual Diff, Field Changes)."""
    from openpyxl import Workbook
    from openpyxl.comments import Comment
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    left = require_file(left_path, "left XLSX input")
    right = require_file(right_path, "right XLSX input")
    target = require_output(output, [left, right])
    key_columns = [value.strip() for value in keys.split(",") if value.strip()]
    if not key_columns:
        raise OfficeToolError("at least one key column is required")

    left_headers, left_rows = _records(left, mode, left_sheet)
    right_headers, right_rows = _records(right, mode, right_sheet)
    for header in key_columns:
        if header not in left_headers or header not in right_headers:
            raise OfficeToolError(f"key column is missing from an input: {header}")

    def build_index(rows: list[dict[str, Any]], label: str) -> dict[str, dict[str, Any]]:
        idx: dict[str, dict[str, Any]] = {}
        for row in rows:
            k = _key([row.get(c) for c in key_columns])
            if k in idx:
                raise OfficeToolError(f"duplicate key in {label}: {k}")
            idx[k] = row
        return idx

    left_index = build_index(left_rows, "left input")
    right_index = build_index(right_rows, "right input")
    all_columns = list(dict.fromkeys(left_headers + right_headers))

    if numeric_columns:
        num_cols = [c.strip() for c in numeric_columns.split(",") if c.strip()]
    else:
        num_cols = []
        for col in all_columns:
            if col in key_columns:
                continue
            sample = [
                row.get(col)
                for row in (left_rows + right_rows)
                if row.get(col) is not None
            ]
            if sample and all(_to_decimal(v) is not None for v in sample):
                num_cols.append(col)

    tol = Decimal(str(tolerance))
    added_count = 0
    removed_count = 0
    changed_rows = 0
    unchanged_rows = 0
    field_changes: list[list[Any]] = []
    detail_rows: list[tuple[str, dict[str, Any], dict[str, tuple[Any, Any]]]] = []

    def display_key(row: dict[str, Any]) -> str:
        parts = [str(row.get(c, "")) for c in key_columns]
        return " | ".join(parts)

    def safe_display(val: Any) -> Any:
        if isinstance(val, FormulaValue):
            return str(val)
        return val

    for k in sorted(left_index.keys() | right_index.keys()):
        l_row = left_index.get(k)
        r_row = right_index.get(k)
        if l_row is None and r_row is not None:
            added_count += 1
            detail_rows.append(("新增", r_row, {}))
            field_changes.append(["新增", display_key(r_row), "", "", "", ""])
            continue
        if r_row is None and l_row is not None:
            removed_count += 1
            detail_rows.append(("已移除", l_row, {}))
            field_changes.append(["已移除", display_key(l_row), "", "", "", ""])
            continue
        assert l_row is not None and r_row is not None
        diffs: dict[str, tuple[Any, Any]] = {}
        for col in all_columns:
            if col in key_columns:
                continue
            lv = l_row.get(col)
            rv = r_row.get(col)
            ld = _to_decimal(lv)
            rd = _to_decimal(rv)
            if ld is not None and rd is not None:
                if abs(rd - ld) > tol:
                    diffs[col] = (lv, rv)
                    field_changes.append(
                        [
                            "有变动",
                            display_key(r_row),
                            col,
                            safe_display(lv),
                            safe_display(rv),
                            float(rd - ld),
                        ]
                    )
            elif _key(lv) != _key(rv):
                diffs[col] = (lv, rv)
                field_changes.append(
                    [
                        "有变动",
                        display_key(r_row),
                        col,
                        safe_display(lv),
                        safe_display(rv),
                        "",
                    ]
                )
        if diffs:
            changed_rows += 1
            detail_rows.append(("有变动", r_row, diffs))
        else:
            unchanged_rows += 1
            detail_rows.append(("无变化", r_row, {}))

    # Numeric roll-up summary
    numeric_summary: list[dict[str, Any]] = []
    for col in num_cols:
        l_sum = sum((_to_decimal(r.get(col)) or Decimal(0) for r in left_rows), Decimal(0))
        r_sum = sum((_to_decimal(r.get(col)) or Decimal(0) for r in right_rows), Decimal(0))
        delta = r_sum - l_sum
        numeric_summary.append(
            {
                "column": col,
                "leftSum": float(l_sum),
                "rightSum": float(r_sum),
                "delta": float(delta),
            }
        )

    # Build styled workbook
    wb = Workbook()
    thin = Side(border_style="thin", color="D0D7DE")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    header_fill = PatternFill("solid", fgColor="1F4E78")
    header_font = Font(bold=True, color="FFFFFF")
    fill_added = PatternFill("solid", fgColor="E6F4EA")
    fill_removed = PatternFill("solid", fgColor="FCE8E6")
    fill_changed = PatternFill("solid", fgColor="FEF7E0")
    bold_font = Font(bold=True)

    def assign_safe(cell: Any, val: Any) -> None:
        raw = str(val) if isinstance(val, FormulaValue) else val
        cell.value = raw
        if isinstance(raw, str) and raw.startswith("="):
            cell.data_type = "s"
        cell.border = border

    def auto_width(ws: Any) -> None:
        for col_idx in range(1, (ws.max_column or 0) + 1):
            letter = get_column_letter(col_idx)
            best = 10
            for r in range(1, min((ws.max_row or 0) + 1, 200)):
                v = ws.cell(r, col_idx).value
                if v is None:
                    continue
                text = str(v)
                width = sum(2 if ord(ch) > 127 else 1 for ch in text)
                best = max(best, min(width + 4, 42))
            ws.column_dimensions[letter].width = best

    # Sheet 1: 汇总看板
    ws_sum = wb.active
    ws_sum.title = "汇总看板"
    ws_sum.append(["指标", "数值"])
    for c in range(1, 3):
        cell = ws_sum.cell(1, c)
        cell.fill = header_fill
        cell.font = header_font
        cell.border = border
    summary_metrics = [
        ("期初/左表行数", len(left_rows)),
        ("期末/右表行数", len(right_rows)),
        ("新增行数", added_count),
        ("已移除行数", removed_count),
        ("有变动行数", changed_rows),
        ("无变化行数", unchanged_rows),
        ("字段变更条目数", len(field_changes)),
    ]
    for r_idx, (label, val) in enumerate(summary_metrics, 2):
        assign_safe(ws_sum.cell(r_idx, 1), label)
        assign_safe(ws_sum.cell(r_idx, 2), val)

    if numeric_summary:
        start_row = len(summary_metrics) + 4
        ws_sum.cell(start_row - 1, 1, "数值列汇总变动").font = bold_font
        num_headers = ["字段", "期初合计", "期末合计", "净变动"]
        for c_idx, h in enumerate(num_headers, 1):
            cell = ws_sum.cell(start_row, c_idx, h)
            cell.fill = header_fill
            cell.font = header_font
            cell.border = border
        for offset, item in enumerate(numeric_summary, 1):
            row_num = start_row + offset
            assign_safe(ws_sum.cell(row_num, 1), item["column"])
            assign_safe(ws_sum.cell(row_num, 2), item["leftSum"])
            assign_safe(ws_sum.cell(row_num, 3), item["rightSum"])
            assign_safe(ws_sum.cell(row_num, 4), item["delta"])
            for c_idx in (2, 3, 4):
                ws_sum.cell(row_num, c_idx).number_format = "#,##0.00"
    auto_width(ws_sum)

    # Sheet 2: 明细对比
    ws_detail = wb.create_sheet("明细对比")
    detail_headers = ["对比状态", *all_columns]
    for c_idx, h in enumerate(detail_headers, 1):
        cell = ws_detail.cell(1, c_idx, h)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center")
        cell.border = border
    for r_idx, (status, row_data, diffs) in enumerate(detail_rows, 2):
        status_cell = ws_detail.cell(r_idx, 1)
        assign_safe(status_cell, status)
        row_fill = (
            fill_added
            if status == "新增"
            else fill_removed
            if status == "已移除"
            else None
        )
        if row_fill is not None:
            status_cell.fill = row_fill
        elif status == "有变动":
            status_cell.fill = fill_changed
        for c_idx, col in enumerate(all_columns, 2):
            cell = ws_detail.cell(r_idx, c_idx)
            assign_safe(cell, safe_display(row_data.get(col)))
            if row_fill is not None:
                cell.fill = row_fill
            elif col in diffs:
                cell.fill = fill_changed
                old_val, new_val = diffs[col]
                cell.comment = Comment(
                    f"旧值: {safe_display(old_val)}\n新值: {safe_display(new_val)}",
                    "Office增强",
                )
    ws_detail.freeze_panes = "B2"
    auto_width(ws_detail)

    # Sheet 3: 字段变更清单
    ws_changes = wb.create_sheet("字段变更清单")
    change_headers = ["对比状态", "主键", "字段", "旧值", "新值", "差额"]
    for c_idx, h in enumerate(change_headers, 1):
        cell = ws_changes.cell(1, c_idx, h)
        cell.fill = header_fill
        cell.font = header_font
        cell.border = border
    for r_idx, record in enumerate(field_changes, 2):
        for c_idx, val in enumerate(record, 1):
            cell = ws_changes.cell(r_idx, c_idx)
            assign_safe(cell, val)
            if c_idx == 1:
                if val == "新增":
                    cell.fill = fill_added
                elif val == "已移除":
                    cell.fill = fill_removed
                elif val == "有变动":
                    cell.fill = fill_changed
    ws_changes.freeze_panes = "A2"
    auto_width(ws_changes)

    def write(path: Path) -> None:
        wb.save(str(path))

    try:
        atomic_target(target, write, ".xlsx")
    finally:
        wb.close()

    return {
        "operation": "xlsx-reconcile",
        "mode": mode,
        "leftRows": len(left_rows),
        "rightRows": len(right_rows),
        "added": added_count,
        "removed": removed_count,
        "changedRows": changed_rows,
        "unchangedRows": unchanged_rows,
        "fieldChanges": len(field_changes),
        "numericSummary": numeric_summary,
        "output": str(target),
    }
