"""Structured XML operations for bounded custom paths and chart data evidence."""
import io
import json
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
NS = {'a':'http://schemas.openxmlformats.org/drawingml/2006/main','p':'http://schemas.openxmlformats.org/presentationml/2006/main','c':'http://schemas.openxmlformats.org/drawingml/2006/chart','r':'http://schemas.openxmlformats.org/officeDocument/2006/relationships','s':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
for key,value in NS.items(): ET.register_namespace(key,value)
def tag(ns,name): return '{'+NS[ns]+'}'+name

def patch_paths(path, patches):
    with zipfile.ZipFile(path) as source:
        files={name:source.read(name) for name in source.namelist()}
    for index, entries in enumerate(patches):
        if not entries: continue
        name=f'ppt/slides/slide{index+1}.xml';root=ET.fromstring(files[name])
        for entry in entries:
            shapes=[node for node in root.iter(tag('p','sp')) if node.find('p:nvSpPr/p:cNvPr',NS) is not None and node.find('p:nvSpPr/p:cNvPr',NS).get('name')==entry['id']]
            if len(shapes)!=1: raise ValueError('custom geometry requires exactly one stable shape identity')
            properties=shapes[0].find('p:spPr',NS)
            for old in list(properties):
                if old.tag in (tag('a','prstGeom'),tag('a','custGeom')): properties.remove(old)
            geometry=ET.Element(tag('a','custGeom'))
            properties.insert(1 if len(properties) and properties[0].tag==tag('a','xfrm') else 0,geometry)
            for child in ('avLst','gdLst','ahLst','cxnLst'): ET.SubElement(geometry,tag('a',child))
            ET.SubElement(geometry,tag('a','rect'),{'l':'0','t':'0','r':'r','b':'b'})
            paths=ET.SubElement(geometry,tag('a','pathLst'));node=ET.SubElement(paths,tag('a','path'),{'w':'1000000','h':'1000000'})
            for command in entry['customGeometry']:
                kind={'move':'moveTo','line':'lnTo','cubic':'cubicBezTo','quadratic':'quadBezTo','close':'close'}[command['kind']]
                child=ET.SubElement(node,tag('a',kind))
                for point in command['points']: ET.SubElement(child,tag('a','pt'),{'x':str(round(point['x']*1000000)),'y':str(round(point['y']*1000000))})
        files[name]=ET.tostring(root,encoding='utf-8',xml_declaration=True)
    with zipfile.ZipFile(path,'w',zipfile.ZIP_DEFLATED) as out:
        for name,content in files.items(): out.writestr(name,content)

def check_workbook(book, refs, errors):
    strings = []
    if 'xl/sharedStrings.xml' in book.namelist():
        strings = [''.join(item.itertext()) for item in ET.fromstring(book.read('xl/sharedStrings.xml'))]
    work = ET.fromstring(book.read('xl/workbook.xml'))
    relations = {r.get('Id'): r.get('Target') for r in ET.fromstring(book.read('xl/_rels/workbook.xml.rels'))}
    sheets = {s.get('name'): posixpath.normpath(posixpath.join('xl', relations[s.get(tag('r','id'))]))
              for s in work.findall('s:sheets/s:sheet', NS)}
    # Series values, labels and titles normally share one worksheet.
    by_sheet = {}
    for formula, expected, numeric in refs:
        try:
            sheet, address = formula.rsplit('!', 1)
            path = sheets[sheet.strip("'").replace("''", "'")]
            first, separator, last = address.replace('$', '').partition(':')
            a = re.fullmatch(r'([A-Z]+)(\d+)', first)
            b = re.fullmatch(r'([A-Z]+)(\d+)', last if separator else first)
            if not a or not b or a[1] != b[1]:
                raise ValueError('non-column-reference')
            if path not in by_sheet:
                xml = ET.fromstring(book.read(path))
                by_sheet[path] = {c.get('r'): c for c in xml.findall('.//s:c', NS)}
            actual = []
            for row in range(int(a[2]), int(b[2]) + 1):
                cell = by_sheet[path][f'{a[1]}{row}']
                value = cell.findtext('s:v', namespaces=NS)
                if cell.get('t') == 's':
                    value = strings[int(value)]
                elif cell.get('t') == 'inlineStr':
                    value = ''.join(cell.find('s:is', NS).itertext())
                actual.append(float(value) if numeric else value)
            if actual != expected:
                errors.append('workbook-values')
        except (KeyError, TypeError, ValueError, AttributeError, IndexError):
            errors.append('workbook-reference')


def audit_charts(deck, charts):
    output = []
    names = set(deck.namelist())
    for chart in charts:
        errors = []
        name = chart['chartPath']
        if not name or name not in names:
            output.append({'id': chart['id'], 'passed': False, 'errors': ['chart-missing']})
            continue
        root = ET.fromstring(deck.read(name))
        series = root.findall('.//c:ser', NS)
        expected = chart['series'] * (2 if chart.get('kind') == 'lineArea' else 1)
        if len(series) != len(expected):
            errors.append('series-count')
        refs = []
        for node, source in zip(series, expected):
            categories = (node.findall('c:cat/c:strRef/c:strCache/c:pt/c:v', NS) +
                          node.findall('c:cat/c:multiLvlStrRef/c:multiLvlStrCache/c:lvl/c:pt/c:v', NS))
            if [item.text or '' for item in categories] != source['labels']:
                errors.append('category-cache')
            if [float(item.text) for item in node.findall('c:val/c:numRef/c:numCache/c:pt/c:v', NS)] != source['values']:
                errors.append('numeric-cache')
            title = node.findtext('c:tx/c:strRef/c:strCache/c:pt/c:v', namespaces=NS) or node.findtext('c:tx/c:v', namespaces=NS)
            if title != source['name']:
                errors.append('series-name')
            for section, values in [('cat', source['labels']), ('val', source['values']), ('tx', [source['name']])]:
                formula = (node.findtext(f'c:{section}/c:multiLvlStrRef/c:f', namespaces=NS) or
                           node.findtext(f'c:{section}/c:strRef/c:f', namespaces=NS) or
                           node.findtext(f'c:{section}/c:numRef/c:f', namespaces=NS))
                refs.append((formula, values, section == 'val'))
        rel_name = posixpath.join(posixpath.dirname(name), '_rels', posixpath.basename(name) + '.rels')
        external = root.find('c:externalData', NS)
        rid = external.get(tag('r', 'id')) if external is not None else None
        workbook = None
        if rel_name in names:
            relation = next((r for r in ET.fromstring(deck.read(rel_name)) if r.get('Id') == rid
                             and r.get('Type', '').endswith('/package') and r.get('TargetMode') != 'External'), None)
            if relation is not None:
                workbook = posixpath.normpath(posixpath.join(posixpath.dirname(name), relation.get('Target', '')))
        if not workbook or workbook not in names:
            errors.append('workbook-relationship')
        else:
            with zipfile.ZipFile(io.BytesIO(deck.read(workbook))) as book:
                check_workbook(book, refs, errors)
        output.append({'id': chart['id'], 'chartPath': name, 'workbookPath': workbook,
                       'passed': not errors, 'errors': sorted(set(errors))})
    return output


def audit_tables(deck, tables):
    output = []
    last_slide = None
    for table in tables:
        index = table['slideIndex']
        if index != last_slide:
            root = ET.fromstring(deck.read(f"ppt/slides/slide{index + 1}.xml"))
            frames = {}
            for node in root.iter(tag('p', 'graphicFrame')):
                identity = node.find('p:nvGraphicFramePr/p:cNvPr', NS)
                if identity is not None:
                    frames.setdefault(identity.get('name'), []).append(node)
            last_slide = index
        matches = frames.get(table['id'], [])
        if len(matches) != 1:
            output.append({'id': table['id'], 'passed': False, 'errors': ['table-object-identity']})
            continue
        actual = matches[0].find('.//a:tbl', NS)
        if actual is None:
            output.append({'id': table['id'], 'passed': False, 'errors': ['native-table-missing']})
            continue
        errors = []
        rows = actual.findall('a:tr', NS)
        cells = [row.findall('a:tc', NS) for row in rows]
        occupied = set()
        expected = []
        for row_index, row in enumerate(table['rows']):
            column = 0
            for value in row:
                while (row_index, column) in occupied:
                    column += 1
                cell = value if isinstance(value, dict) else {'text': str(value)}
                rowspan, colspan = cell.get('rowspan', 1), cell.get('colspan', 1)
                text = ''.join(run.get('text', '') for run in cell['runs']) if cell.get('runs') else str(cell.get('text', ''))
                expected.append((row_index, column, rowspan, colspan, text))
                for y in range(row_index, row_index + rowspan):
                    for x in range(column, column + colspan):
                        occupied.add((y, x))
                column += colspan
        if len(rows) != len(table['rows']):
            errors.append('row-count')
        if sum(c.get('hMerge') != '1' and c.get('vMerge') != '1' for row in cells for c in row) != len(expected):
            errors.append('cell-count')
        recovered = 0
        for row, column, rowspan, colspan, text in expected:
            try:
                cell = cells[row][column]
                content = ''.join(cell.find('a:txBody', NS).itertext())
                same = ''.join(content.split()) == ''.join(text.split())
                if not same:
                    errors.append('cell-text')
                if (int(cell.get('rowSpan', '1')) != rowspan or int(cell.get('gridSpan', '1')) != colspan or
                        cell.get('hMerge') == '1' or cell.get('vMerge') == '1'):
                    errors.append('cell-merge')
                recovered += same
            except (IndexError, AttributeError, ValueError):
                errors.append('cell-missing')
        output.append({'id': table['id'], 'slideIndex': index, 'sourceCellCount': len(expected),
                       'retainedCellTextCount': recovered, 'cellTextRetention': recovered / len(expected) if expected else None,
                       'rowHeightsEmu': [int(row.get('h', '0')) for row in rows], 'passed': not errors, 'errors': sorted(set(errors))})
    return output


if __name__ == '__main__':
    operation, path = sys.argv[1:]
    payload = json.load(sys.stdin)
    if operation == 'patch-paths':
        patch_paths(path, payload)
        print('{}')
        sys.exit()
    with zipfile.ZipFile(path) as deck:
        if operation == 'audit-native':
            result = {'chartData': audit_charts(deck, payload['charts']), 'tables': audit_tables(deck, payload['tables'])}
        elif operation == 'audit-tables':
            result = audit_tables(deck, payload)
        elif operation == 'audit-charts':
            result = audit_charts(deck, payload)
        else:
            raise ValueError('unknown operation')
    print(json.dumps(result))
