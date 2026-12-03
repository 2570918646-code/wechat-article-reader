"""Read a link column from XLSX or CSV without opening or fetching its URLs."""

import argparse
import csv
import json
import posixpath
import re
import sys
from pathlib import Path
from io import StringIO
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile


HEADERS = ("原文链接", "文章链接", "微信链接", "链接", "url")
CELL_REFERENCE = re.compile(r"\$?([A-Z]+)\$?([1-9][0-9]*)", re.IGNORECASE)
LITERAL_HYPERLINK = re.compile(
    r'^\s*=?\s*(?:_xlfn\.)?HYPERLINK\s*\(\s*"((?:[^"]|"")*)"\s*(?:[,;].*)?\)\s*$',
    re.IGNORECASE,
)


class InputError(Exception):
    pass


def link_url(value):
    value = value.strip()
    if not value or any(character.isspace() or ord(character) < 32 for character in value):
        return None
    try:
        url = urlsplit(value)
        if url.scheme in {"http", "https"} and url.hostname and url.username is None:
            return value
    except ValueError:
        pass
    return None


def formula_url(value):
    match = LITERAL_HYPERLINK.match(value)
    return link_url(match[1].replace('""', '"')) if match else None


def choose_column(headers, aliases):
    columns = {}
    for index, value in headers:
        columns.setdefault(value.strip().casefold(), index)
    return next((columns[alias] for alias in aliases if alias in columns), None)


def xml(archive, name):
    return ET.fromstring(archive.read(name))


def part_path(parent, target):
    if target.startswith("/"):
        return target.lstrip("/")
    return posixpath.normpath(posixpath.join(posixpath.dirname(parent), target))


def relationships(archive, part):
    directory, name = posixpath.split(part)
    path = posixpath.join(directory, "_rels", name + ".rels")
    if path not in archive.namelist():
        return {}
    return {item.attrib["Id"]: item for item in xml(archive, path).findall("{*}Relationship")}


def relationship_id(element):
    return next((value for key, value in element.attrib.items() if key.endswith("}id")), None)


def rich_text(element):
    if element is None:
        return ""
    parts = element.findall("{*}t") + element.findall("{*}r/{*}t")
    return "".join(part.text or "" for part in parts)


def cell_text(cell, shared):
    kind = cell.get("t")
    if kind == "inlineStr":
        return rich_text(cell.find("{*}is"))
    value = cell.findtext("{*}v", "")
    if kind == "s":
        return rich_text(shared[int(value)]) if value.isdecimal() else ""
    return value


def column_number(letters):
    number = 0
    for letter in letters.upper():
        number = number * 26 + ord(letter) - ord("A") + 1
    return number


def indexed_cells(row):
    column = 0
    for cell in row.findall("{*}c"):
        ref = CELL_REFERENCE.fullmatch(cell.get("r", ""))
        column = column_number(ref[1]) if ref else column + 1
        yield column, cell


def linked_cells(archive, part, sheet, column):
    links = {}
    entries = sheet.findall("{*}hyperlinks/{*}hyperlink")
    if not entries:
        return links
    rels = relationships(archive, part)
    for entry in entries:
        ref = CELL_REFERENCE.fullmatch(entry.get("ref", ""))
        if not ref or column_number(ref[1]) != column:
            continue
        target = rels.get(relationship_id(entry))
        href = None
        if target is not None and target.get("TargetMode") == "External":
            href = link_url(target.get("Target", ""))
        links[int(ref[2])] = href
    return links


def worksheet_urls(archive, part, shared, aliases):
    sheet = xml(archive, part)
    links = {}
    selected = None
    header_row = 0
    row_number = 0
    values = {}
    for row in sheet.findall("{*}sheetData/{*}row"):
        row_number = int(row.get("r", row_number + 1))
        cells = indexed_cells(row)
        if selected is None:
            selected = choose_column(((column, cell_text(cell, shared)) for column, cell in cells), aliases)
            header_row = row_number
            if selected is not None:
                links = linked_cells(archive, part, sheet, selected)
            continue
        cell = next((cell for column, cell in cells if column == selected), None)
        if cell is None or row_number in links:
            continue
        formula = cell.find("{*}f")
        href = formula_url(formula.text or "") if formula is not None else link_url(cell_text(cell, shared))
        if href:
            values[row_number] = href
    if selected is None:
        return None
    for row_number, href in links.items():
        if row_number > header_row and href:
            values[row_number] = href
    return sorted(values.items())


def read_xlsx(path, sheet_name, aliases):
    records = []
    found_header = False
    with ZipFile(path) as archive:
        package = relationships(archive, "")
        document = next((item for item in package.values() if item.get("Type", "").endswith("/officeDocument")), None)
        workbook = part_path("", document.attrib["Target"]) if document is not None else "xl/workbook.xml"
        rels = relationships(archive, workbook)
        shared_part = next((item for item in rels.values() if item.get("Type", "").endswith("/sharedStrings")), None)
        shared = xml(archive, part_path(workbook, shared_part.attrib["Target"])).findall("{*}si") if shared_part is not None else []
        sheets = xml(archive, workbook).findall("{*}sheets/{*}sheet")
        if sheet_name is not None:
            sheets = [sheet for sheet in sheets if sheet.get("name") == sheet_name]
            if not sheets:
                raise InputError("找不到指定工作表。")
        for sheet in sheets:
            rel = rels.get(relationship_id(sheet))
            if rel is None or not rel.get("Type", "").endswith("/worksheet"):
                continue
            rows = worksheet_urls(archive, part_path(workbook, rel.attrib["Target"]), shared, aliases)
            if rows is not None:
                found_header = True
                records.extend({"url": url, "sheet": sheet.attrib["name"], "row": number} for number, url in rows)
    if not found_header:
        raise InputError("没有找到指定或支持的链接列表头。")
    return records


def csv_text(data):
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("gb18030")


def read_csv(path, aliases):
    records = []
    selected = None
    line = 1
    reader = csv.reader(StringIO(csv_text(path.read_bytes()), newline=""))
    for row in reader:
        number, line = line, reader.line_num + 1
        if selected is None:
            selected = choose_column(enumerate(row), aliases)
        elif selected < len(row):
            value = row[selected]
            url = formula_url(value) or link_url(value)
            if url:
                records.append({"url": url, "sheet": "CSV", "row": number})
    if selected is None:
        raise InputError("没有找到指定或支持的链接列表头。")
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", type=Path)
    parser.add_argument("--sheet", help="XLSX sheet name. By default inspect all worksheets.")
    parser.add_argument("--column", help="Exact link header after trimming whitespace, case-insensitive.")
    args = parser.parse_args()
    aliases = (args.column.strip().casefold(),) if args.column is not None else HEADERS
    try:
        suffix = args.path.suffix.lower()
        if suffix == ".xlsx":
            records = read_xlsx(args.path, args.sheet, aliases)
        elif suffix == ".csv":
            if args.sheet is not None:
                raise InputError("CSV 没有工作表，请省略 --sheet。")
            records = read_csv(args.path, aliases)
        else:
            raise InputError("只支持 .xlsx 或 .csv 输入。")
    except InputError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (OSError, BadZipFile, ET.ParseError, KeyError, ValueError, IndexError, RuntimeError, csv.Error):
        print("无法读取输入文件，请检查文件是否存在、可读且格式有效。", file=sys.stderr)
        return 1
    sys.stdout.buffer.write((json.dumps(records, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
