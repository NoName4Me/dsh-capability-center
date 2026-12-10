#!/usr/bin/env python3
"""Chinese document proofreading checks and dynamic DOCX template filling."""

from __future__ import annotations

import copy
import datetime
import json
import re
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Iterable

from office_tools import (
    OfficeToolError,
    PLACEHOLDER,
    atomic_target,
    iter_docx_paragraphs,
    replace_in_paragraph,
    require_file,
    require_output,
)

ROW_LOOP_START = re.compile(r"{{\s*#([A-Za-z0-9_.-]+)\s*}}")
ROW_LOOP_END = re.compile(r"{{\s*/([A-Za-z0-9_.-]+)\s*}}")
COND_OPEN = re.compile(r"^{{\s*#(if|unless)\s+([A-Za-z0-9_.-]+)\s*}}$")
COND_CLOSE = re.compile(r"^{{\s*/(if|unless)\s*}}$")

# Financial Chinese uppercase RMB parsing
CN_UPPER_DIGITS = {
    "零": 0,
    "〇": 0,
    "壹": 1,
    "贰": 2,
    "貳": 2,
    "叁": 3,
    "參": 3,
    "肆": 4,
    "伍": 5,
    "陆": 6,
    "陸": 6,
    "柒": 7,
    "捌": 8,
    "玖": 9,
}
CN_UPPER_SMALL_UNITS = {"拾": 10, "佰": 100, "仟": 1000}
CN_UPPER_BIG_UNITS = {"万": 10_000, "萬": 10_000, "亿": 100_000_000, "億": 100_000_000}
CN_UPPER_AMOUNT_RE = re.compile(
    r"(?:人民币)?([零〇壹贰貳叁參肆伍陆陸柒捌玖拾佰仟万萬亿億]{1,32}(?:圆|圓|元)(?:[零〇壹贰貳叁參肆伍陆陸柒捌玖角分厘毫]{0,10})?[整正]?)"
)
CN_MIXED_UPPER_RE = re.compile(
    r"[壹贰貳叁參肆伍陆陸柒捌玖拾佰仟][零〇壹贰貳叁參肆伍陆陸柒捌玖拾佰仟万萬亿億一二三四五六七八九十百千]*[一二三四五六七八九十百千][零〇壹贰貳叁參肆伍陆陸柒捌玖拾佰仟万萬亿億圆圓元角分整正]+"
)
ARABIC_AMOUNT_RE = re.compile(
    r"(?:"
    r"(?:RMB|CNY|¥|￥|人民币)\s*([0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?)\s*(亿元|万元|千元|百元|亿|万|元|圆)?"
    r"|"
    r"([0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?)\s*(亿元|万元|千元|百元|亿|万|元|圆)"
    r")"
)

# Chinese ID card (GB 11643-1999) and Unified Social Credit Code (GB 32100-2015)
ID_CARD_RE = re.compile(
    r"(?<!\d)([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?!\d)"
)
ID_WEIGHTS = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
ID_CHECK_CODES = "10X98765432"

USCC_RE = re.compile(
    r"(?<![0-9A-Za-z])([159Y][1239][0-9]{6}[0-9A-HJ-NPQRTUWXY]{10})(?![0-9A-Za-z])"
)
USCC_CHARSET = "0123456789ABCDEFGHJKLMNPQRTUWXY"
USCC_WEIGHTS = (1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28)

CN_SEQ_DIGITS = {
    "零": 0,
    "〇": 0,
    "一": 1,
    "二": 2,
    "两": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
}

HEADING_PATTERNS: list[tuple[str, int, re.Pattern[str], bool]] = [
    ("cn_level1", 1, re.compile(r"^\s*([一二三四五六七八九十百零〇]+)、"), True),
    ("cn_level2", 2, re.compile(r"^\s*（([一二三四五六七八九十百零〇]+)）"), True),
    ("cn_article", 1, re.compile(r"^\s*第([一二三四五六七八九十百零〇\d]+)条"), True),
    ("arabic_dot", 3, re.compile(r"^\s*(\d+)\.(?!\d)"), False),
    ("arabic_paren", 4, re.compile(r"^\s*[（(](\d+)[）)]"), False),
]

SUSPICIOUS_PLACEHOLDER_RE = re.compile(
    r"{{\s*[^{}]+\s*}}|【\s*(?:待填|待补充|待确认|此处填写)[^】]*】|\[\s*(?:待填|TBD|TODO)[^\]]*\]|\b(?:TODO|TBD|XXXX)\b|_{4,}"
)
REPEATED_PUNCT_RE = re.compile(r"(，，|。。|、、|；；|：：)")


def _parse_cn_section(section: str) -> int | None:
    total = 0
    current = 0
    has_digit = False
    for ch in section:
        if ch in CN_UPPER_DIGITS:
            current = CN_UPPER_DIGITS[ch]
            has_digit = True
        elif ch in CN_UPPER_SMALL_UNITS:
            unit = CN_UPPER_SMALL_UNITS[ch]
            if not has_digit and unit == 10:
                current = 1
            total += current * unit
            current = 0
            has_digit = False
        else:
            return None
    return total + current


def parse_cn_upper_amount(text: str) -> Decimal | None:
    """Parse Chinese uppercase RMB text (e.g. 壹仟贰佰万元整) into exact Decimal yuan."""
    cleaned = text.strip()
    if cleaned.startswith("人民币"):
        cleaned = cleaned[3:]
    cleaned = cleaned.rstrip("整正")
    if not cleaned:
        return None
    yuan_match = re.split(r"[圆圓元]", cleaned, maxsplit=1)
    if len(yuan_match) != 2:
        return None
    int_part, frac_part = yuan_match[0], yuan_match[1]
    if not int_part:
        return None

    # Split integer part by 亿 and 万
    total_yuan = Decimal(0)
    remaining = int_part
    for big_char, multiplier in (("亿", 100_000_000), ("億", 100_000_000)):
        if big_char in remaining:
            head, remaining = remaining.split(big_char, 1)
            sec = _parse_cn_section(head)
            if sec is None:
                return None
            total_yuan += Decimal(sec) * Decimal(multiplier)
    for big_char, multiplier in (("万", 10_000), ("萬", 10_000)):
        if big_char in remaining:
            head, remaining = remaining.split(big_char, 1)
            sec = _parse_cn_section(head)
            if sec is None:
                return None
            total_yuan += Decimal(sec) * Decimal(multiplier)
    if remaining:
        sec = _parse_cn_section(remaining)
        if sec is None:
            return None
        total_yuan += Decimal(sec)

    # Fractional part: 角 (0.1), 分 (0.01), 厘 (0.001), 毫 (0.0001)
    frac_units = {
        "角": Decimal("0.1"),
        "分": Decimal("0.01"),
        "厘": Decimal("0.001"),
        "毫": Decimal("0.0001"),
    }
    pending_digit: int | None = None
    for ch in frac_part:
        if ch in CN_UPPER_DIGITS:
            pending_digit = CN_UPPER_DIGITS[ch]
        elif ch in frac_units:
            if pending_digit is None:
                return None
            total_yuan += Decimal(pending_digit) * frac_units[ch]
            pending_digit = None
        else:
            return None
    return total_yuan


def parse_arabic_amount(number_text: str, unit: str) -> Decimal | None:
    try:
        base = Decimal(number_text.replace(",", ""))
    except InvalidOperation:
        return None
    scale = {
        "元": Decimal(1),
        "圆": Decimal(1),
        "百元": Decimal(100),
        "千元": Decimal(1_000),
        "万": Decimal(10_000),
        "万元": Decimal(10_000),
        "亿": Decimal(100_000_000),
        "亿元": Decimal(100_000_000),
    }.get(unit)
    if scale is None:
        return None
    return base * scale


def validate_cn_id_card(code: str) -> tuple[bool, str | None]:
    if len(code) != 18:
        return False, "length"
    birth = code[6:14]
    try:
        datetime.date(int(birth[0:4]), int(birth[4:6]), int(birth[6:8]))
    except ValueError:
        return False, "invalid-birth-date"
    total = sum(int(ch) * w for ch, w in zip(code[:17], ID_WEIGHTS))
    expected = ID_CHECK_CODES[total % 11]
    if code[17].upper() != expected:
        return False, f"expected-check-digit-{expected}"
    return True, None


def validate_uscc(code: str) -> tuple[bool, str | None]:
    if len(code) != 18:
        return False, "length"
    upper = code.upper()
    total = 0
    for ch, weight in zip(upper[:17], USCC_WEIGHTS):
        idx = USCC_CHARSET.find(ch)
        if idx < 0:
            return False, "invalid-character"
        total += idx * weight
    remainder = (31 - (total % 31)) % 31
    expected = USCC_CHARSET[remainder]
    if upper[17] != expected:
        return False, f"expected-check-char-{expected}"
    return True, None


def _mask_identifier(code: str) -> str:
    if len(code) <= 8:
        return code
    return f"{code[:6]}{'*' * (len(code) - 10)}{code[-4:]}"


def _parse_cn_seq_number(token: str) -> int | None:
    if token.isdigit():
        return int(token)
    total = 0
    current = 0
    for ch in token:
        if ch in CN_SEQ_DIGITS:
            current = CN_SEQ_DIGITS[ch]
        elif ch == "十":
            total += (current or 1) * 10
            current = 0
        elif ch == "百":
            total += (current or 1) * 100
            current = 0
        else:
            return None
    return total + current


def docx_qa(
    input_path: str,
    *,
    output: str | None = None,
    checks: Iterable[str] | None = None,
) -> dict[str, Any]:
    """Run read-only financial & official document QA checks on a DOCX file."""
    from docx import Document

    source = require_file(input_path, "DOCX input")
    target = require_output(output, [source]) if output else None
    enabled = set(checks) if checks else {"amounts", "ids", "headings", "placeholders"}
    valid_checks = {"amounts", "ids", "headings", "placeholders"}
    unknown = enabled - valid_checks
    if unknown:
        raise OfficeToolError(f"unsupported QA checks: {', '.join(sorted(unknown))}")

    document = Document(str(source))
    issues: list[dict[str, Any]] = []
    paragraphs_scanned = 0
    tables_scanned = len(document.tables)

    def scan_text(text: str, location: str) -> None:
        if not text.strip():
            return
        if "amounts" in enabled:
            for mixed in CN_MIXED_UPPER_RE.finditer(text):
                issues.append(
                    {
                        "category": "amount-format",
                        "severity": "error",
                        "location": location,
                        "detail": f"大写金额混用简体数字：{mixed.group(0)}",
                    }
                )
            upper_matches = list(CN_UPPER_AMOUNT_RE.finditer(text))
            arabic_matches = list(ARABIC_AMOUNT_RE.finditer(text))
            for um in upper_matches:
                u_val = parse_cn_upper_amount(um.group(1))
                if u_val is None:
                    issues.append(
                        {
                            "category": "amount-format",
                            "severity": "warning",
                            "location": location,
                            "detail": f"大写金额格式无法解析：{um.group(0)}",
                        }
                    )
                    continue
                # Find closest Arabic amount within 40 characters
                nearest: tuple[int, re.Match[str], Decimal] | None = None
                for am in arabic_matches:
                    if am.end() <= um.start():
                        dist = um.start() - am.end()
                    elif am.start() >= um.end():
                        dist = am.start() - um.end()
                    else:
                        continue
                    if dist > 40:
                        continue
                    num_str = am.group(1) if am.group(1) is not None else am.group(3)
                    unit_str = (
                        (am.group(2) or "元")
                        if am.group(1) is not None
                        else am.group(4)
                    )
                    a_val = parse_arabic_amount(num_str, unit_str)
                    if a_val is None:
                        continue
                    if nearest is None or dist < nearest[0]:
                        nearest = (dist, am, a_val)
                if nearest is not None:
                    _, am, a_val = nearest
                    if abs(u_val - a_val) > Decimal("0.001"):
                        issues.append(
                            {
                                "category": "amount-mismatch",
                                "severity": "error",
                                "location": location,
                                "uppercase": um.group(0),
                                "uppercaseYuan": str(u_val),
                                "lowercase": am.group(0),
                                "lowercaseYuan": str(a_val),
                                "detail": (
                                    f"大小写金额不一致：{um.group(0)}（{u_val}元）"
                                    f" vs {am.group(0)}（{a_val}元）"
                                ),
                            }
                        )

        if "ids" in enabled:
            for match in ID_CARD_RE.finditer(text):
                code = match.group(1)
                ok, reason = validate_cn_id_card(code)
                if not ok:
                    issues.append(
                        {
                            "category": "invalid-id-card",
                            "severity": "error",
                            "location": location,
                            "masked": _mask_identifier(code),
                            "reason": reason,
                            "detail": f"身份证号校验未通过（{_mask_identifier(code)}：{reason}）",
                        }
                    )
            for match in USCC_RE.finditer(text):
                code = match.group(1)
                ok, reason = validate_uscc(code)
                if not ok:
                    issues.append(
                        {
                            "category": "invalid-uscc",
                            "severity": "error",
                            "location": location,
                            "masked": _mask_identifier(code),
                            "reason": reason,
                            "detail": f"统一社会信用代码校验未通过（{_mask_identifier(code)}：{reason}）",
                        }
                    )

        if "placeholders" in enabled:
            for match in SUSPICIOUS_PLACEHOLDER_RE.finditer(text):
                issues.append(
                    {
                        "category": "unresolved-placeholder",
                        "severity": "warning",
                        "location": location,
                        "token": match.group(0),
                        "detail": f"发现疑似未填占位符：{match.group(0)}",
                    }
                )
            for match in REPEATED_PUNCT_RE.finditer(text):
                issues.append(
                    {
                        "category": "punctuation",
                        "severity": "info",
                        "location": location,
                        "token": match.group(0),
                        "detail": f"发现重复标点：{match.group(0)}",
                    }
                )
            if text.count("（") != text.count("）"):
                issues.append(
                    {
                        "category": "punctuation",
                        "severity": "warning",
                        "location": location,
                        "detail": f"中文括号不配对：左括号 {text.count('（')} 个，右括号 {text.count('）')} 个",
                    }
                )

    # Track heading numbering across body paragraphs
    last_seen: dict[str, int] = {}
    level_of: dict[str, int] = {name: lvl for name, lvl, _, _ in HEADING_PATTERNS}

    for idx, paragraph in enumerate(document.paragraphs, 1):
        paragraphs_scanned += 1
        text = paragraph.text
        location = f"paragraph:{idx}"
        scan_text(text, location)
        if "headings" in enabled and text.strip():
            for name, level, pattern, is_cn in HEADING_PATTERNS:
                match = pattern.match(text)
                if match is None:
                    continue
                value = (
                    _parse_cn_seq_number(match.group(1))
                    if is_cn
                    else int(match.group(1))
                )
                if value is None:
                    break
                # Reset strictly deeper levels when a higher level advances
                for other_name in list(last_seen):
                    if level_of[other_name] > level:
                        del last_seen[other_name]
                prev = last_seen.get(name)
                if prev is not None and value != prev + 1:
                    issues.append(
                        {
                            "category": "heading-sequence",
                            "severity": "warning",
                            "location": location,
                            "sequenceType": name,
                            "previous": prev,
                            "current": value,
                            "detail": f"编号不连续（{name}）：上一项为 {prev}，当前为 {value}",
                        }
                    )
                last_seen[name] = value
                break

    for t_idx, table in enumerate(document.tables, 1):
        for r_idx, row in enumerate(table.rows, 1):
            for c_idx, cell in enumerate(row.cells, 1):
                scan_text(cell.text, f"table:{t_idx}:row:{r_idx}:col:{c_idx}")

    error_count = sum(1 for item in issues if item["severity"] == "error")
    warning_count = sum(1 for item in issues if item["severity"] == "warning")
    info_count = sum(1 for item in issues if item["severity"] == "info")

    result: dict[str, Any] = {
        "operation": "docx-qa",
        "input": str(source),
        "checks": sorted(enabled),
        "paragraphsScanned": paragraphs_scanned,
        "tablesScanned": tables_scanned,
        "status": "passed" if not issues else ("failed" if error_count else "warnings"),
        "summary": {
            "total": len(issues),
            "errors": error_count,
            "warnings": warning_count,
            "info": info_count,
        },
        "issues": issues,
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


def _iter_all_tables(document: Any) -> Iterable[Any]:
    def walk(tables: Iterable[Any]) -> Iterable[Any]:
        for table in tables:
            yield table
            for row in table.rows:
                for cell in row.cells:
                    yield from walk(cell.tables)

    yield from walk(document.tables)
    seen: set[int] = set()
    for section in document.sections:
        for part in (section.header, section.footer):
            identity = id(part._element)
            if identity in seen:
                continue
            seen.add(identity)
            yield from walk(part.tables)


def _expand_table_loops(
    document: Any,
    values: dict[str, Any],
    scalar_values: dict[str, str],
) -> tuple[dict[str, int], dict[str, int]]:
    from docx.table import _Row

    expanded: dict[str, int] = {}
    replaced: dict[str, int] = {}

    for table in list(_iter_all_tables(document)):
        rows = list(table.rows)
        for row in rows:
            cell_texts = [cell.text for cell in row.cells]
            joined = "\n".join(cell_texts)
            start_match = ROW_LOOP_START.search(joined)
            if start_match is None:
                continue
            list_key = start_match.group(1)
            end_token = "{{/" + list_key + "}}"
            if end_token not in joined:
                raise OfficeToolError(
                    f"table row loop {{{{#{list_key}}}}} is missing matching {end_token} in the same row"
                )
            if list_key not in values:
                continue
            items = values[list_key]
            if not isinstance(items, list):
                raise OfficeToolError(
                    f"table loop data for '{list_key}' must be a JSON array"
                )
            start_token = "{{#" + list_key + "}}"
            template_tr = row._tr
            parent_tbl = template_tr.getparent()

            for item_index, item in enumerate(items, 1):
                if not isinstance(item, dict):
                    raise OfficeToolError(
                        f"each item in table loop '{list_key}' must be a JSON object"
                    )
                new_tr = copy.deepcopy(template_tr)
                parent_tbl.insert(parent_tbl.index(template_tr), new_tr)
                new_row = _Row(new_tr, table)
                item_map = dict(scalar_values)
                item_map["@index"] = str(item_index)
                for k, v in item.items():
                    if not isinstance(v, (dict, list)):
                        item_map[str(k)] = "" if v is None else str(v)
                seen_cells: set[int] = set()
                for cell in new_row.cells:
                    if id(cell._tc) in seen_cells:
                        continue
                    seen_cells.add(id(cell._tc))
                    for paragraph in cell.paragraphs:
                        replace_in_paragraph(paragraph, start_token, "")
                        replace_in_paragraph(paragraph, end_token, "")
                        for key, val in item_map.items():
                            count = replace_in_paragraph(paragraph, "{{" + key + "}}", val)
                            if count:
                                replaced[f"{list_key}.{key}"] = (
                                    replaced.get(f"{list_key}.{key}", 0) + count
                                )
            parent_tbl.remove(template_tr)
            expanded[list_key] = expanded.get(list_key, 0) + len(items)
    return expanded, replaced


def _evaluate_conditional_blocks(
    document: Any,
    values: dict[str, Any],
) -> tuple[dict[str, bool], set[str]]:
    evaluated: dict[str, bool] = {}
    used_keys: set[str] = set()
    paragraphs = list(document.paragraphs)
    stack: list[tuple[str, str, bool, Any]] = []
    to_remove: list[Any] = []

    for paragraph in paragraphs:
        stripped = paragraph.text.strip()
        open_match = COND_OPEN.match(stripped)
        if open_match is not None:
            kind, key = open_match.group(1), open_match.group(2)
            raw_val = values.get(key)
            truthy = bool(raw_val)
            keep = truthy if kind == "if" else not truthy
            evaluated[f"{kind}:{key}"] = keep
            used_keys.add(key)
            stack.append((kind, key, keep, paragraph._p))
            to_remove.append(paragraph._p)
            continue
        close_match = COND_CLOSE.match(stripped)
        if close_match is not None:
            kind = close_match.group(1)
            if not stack or stack[-1][0] != kind:
                raise OfficeToolError(
                    f"unmatched conditional closing tag {{{{/{kind}}}}}"
                )
            stack.pop()
            to_remove.append(paragraph._p)
            continue
        if stack and any(not keep for _, _, keep, _ in stack):
            to_remove.append(paragraph._p)

    if stack:
        kind, key, _, _ = stack[-1]
        raise OfficeToolError(
            f"unclosed conditional block {{{{#{kind} {key}}}}}"
        )

    for elem in to_remove:
        parent = elem.getparent()
        if parent is not None:
            parent.remove(elem)
    return evaluated, used_keys


def docx_fill_enhanced(template: str, output: str, data_path: str) -> dict[str, Any]:
    """Fill DOCX template with scalar placeholders, dynamic table row loops, and conditional blocks."""
    from docx import Document

    source = require_file(template, "DOCX template")
    data_file = require_file(data_path, "data JSON")
    target = require_output(output, [source, data_file])
    values = json.loads(data_file.read_text(encoding="utf-8"))
    if not isinstance(values, dict):
        raise OfficeToolError("data JSON must be an object")

    scalar_values = {
        str(key): "" if value is None else str(value)
        for key, value in values.items()
        if not isinstance(value, (list, dict))
    }
    document = Document(str(source))

    conditional_blocks, conditional_keys = _evaluate_conditional_blocks(document, values)
    expanded_tables, table_replacements = _expand_table_loops(
        document, values, scalar_values
    )

    replaced: dict[str, int] = dict(table_replacements)
    for paragraph in iter_docx_paragraphs(document):
        for key, value in scalar_values.items():
            token = "{{" + key + "}}"
            count = replace_in_paragraph(paragraph, token, value)
            if count:
                replaced[key] = replaced.get(key, 0) + count

    total_replacements = sum(replaced.values())
    if (
        total_replacements == 0
        and not expanded_tables
        and not conditional_blocks
    ):
        raise OfficeToolError(
            "DOCX template has no placeholder matching the supplied data"
        )

    unresolved = sorted(
        {
            match.group(1).strip()
            for paragraph in iter_docx_paragraphs(document)
            for match in PLACEHOLDER.finditer(paragraph.text)
        }
    )
    used_top_keys = (
        {key.split(".", 1)[0] for key in replaced}
        | set(expanded_tables)
        | conditional_keys
    )
    unused = sorted(set(str(k) for k in values) - used_top_keys)

    def write(path: Path) -> None:
        document.save(str(path))

    atomic_target(target, write, ".docx")
    result: dict[str, Any] = {
        "operation": "docx-fill",
        "replacements": replaced,
        "unresolvedPlaceholders": unresolved,
        "unusedKeys": unused,
        "status": "complete" if not unresolved else "partial",
        "output": str(target),
    }
    if expanded_tables:
        result["expandedTables"] = expanded_tables
    if conditional_blocks:
        result["conditionalBlocks"] = conditional_blocks
    return result
