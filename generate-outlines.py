# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["pyshp==3.2.1", "shapely==2.1.2"]
# ///
"""Regenerate the station map from World Bank Official Boundaries (CC BY 4.0)."""

from hashlib import sha256
from io import BytesIO
from itertools import pairwise
from pathlib import Path
from textwrap import wrap
from urllib.request import Request, urlopen
from zipfile import ZipFile

import shapefile
import shapely as geo
from shapely.geometry import shape

# October 2026 Admin 0 shapefile, https://datacatalog.worldbank.org/search/dataset/0038272
SOURCE = (
    "https://datacatalogfiles.worldbank.org/ddh-published/0038272/3/DR0095371/"
    "World%20Bank%20Official%20Boundaries%20%28Shapefiles%29/"
    "World%20Bank%20Official%20Boundaries%20-%20Admin%200.zip"
)
SHA256 = "3260ccb5956ed2593b091ed6831d9bd4314fcbde676c2fdf70d1958f5a124623"
CODES = ["HRV", "SVN", "HUN", "BIH", "SRB", "MNE", "AUT", "ITA"]

# One map unit spans about 5 km. Store integer steps of about 25 m in the SVG.
GRID = 200


def project(geometry):
    # Match StationMap.latLonToBase.
    return geo.transform(
        geometry, lambda xy: (xy - [13.2, 46.7]) * [100 / 6.4, -100 / 4.5]
    )


def country_outline(country):
    # Retain whole islands within the map's padding.
    projected = project(country)
    area = geo.box(-50, -50, 150, 150)
    return geo.MultiPolygon([p for p in geo.get_parts(projected) if p.intersects(area)])


def load_countries():
    request = Request(SOURCE, headers={"User-Agent": "dhmz-widget/generate-outlines"})
    with urlopen(request) as response:
        data = response.read()
    if sha256(data).hexdigest() != SHA256:
        raise ValueError("Check the updated World Bank archive before regenerating")

    # Read only the selected countries' geometries from the indexed shapefile.
    with ZipFile(BytesIO(data)) as archive:
        files = {
            ext: BytesIO(archive.read(f"World Bank Official Boundaries - Admin 0.{ext}"))
            for ext in ("shp", "shx", "dbf")
        }
    with shapefile.Reader(**files) as reader:
        countries = {
            record.ISO_A3: country_outline(shape(reader.shape(i)))
            for i, record in enumerate(reader.records())
            if record.ISO_A3 in CODES
        }
    return [countries[code] for code in CODES]


def svg_path(lines):
    # An absolute move starts each subpath. Relative lines keep the numbers small.
    rows = []
    for line in geo.get_parts(lines):
        points = [(round(x * GRID), round(y * GRID)) for x, y in line.coords]
        if line.is_closed:
            points.pop()
        x, y = points[0]
        steps = " ".join(f"{u - x} {v - y}" for (x, y), (u, v) in pairwise(points))
        # A minus sign separates SVG numbers on its own. Only close actual rings.
        path = f"M{x} {y}l" + steps.replace(" -", "-") + ("Z" if line.is_closed else "")
        rows.extend(wrap(path, width=76, break_long_words=False, break_on_hyphens=False))
    # Let esbuild fold the strings so the line breaks don't cost download space.
    return ' " +\n        "'.join(rows)


countries = load_countries()
assert geo.coverage_is_valid(countries)

# Simplify the whole coverage together so each shared edge keeps the same vertices
# on both sides. On small Croatian islands (under about 2.5 km²), a single lost
# headland can put a station offshore. Keep their original vertices.
simplified = geo.coverage_simplify(countries, tolerance=0.05)
parts = []
for original, reduced in zip(countries[0].geoms, simplified[0].geoms, strict=True):
    assert original.intersects(reduced)
    parts.append(original if original.area < 0.1 else reduced)
simplified[0] = geo.MultiPolygon(parts)

rounded = geo.transform(simplified, lambda xy: (xy * GRID).round() / GRID)
assert geo.is_valid(rounded).all() and geo.coverage_is_valid(rounded)

# Check the bay and station locations sensitive to coast and border detail.
assert not rounded[0].contains(project(geo.Point(15.883, 43.731)))  # Šibenik Bay
assert rounded[0].contains(project(geo.Point(15.5669, 43.8468)))  # Radelj
assert rounded[0].contains(project(geo.Point(14.63, 45.59)))  # Parg-Čabar
assert rounded[1].contains(project(geo.Point(15.2719, 45.5986)))  # Boršt, Slovenia

# Croatia owns all its borders. Simplify the remaining lines more aggressively,
# keeping their junctions with Croatia and checking for crossings.
croatia = rounded[0].boundary
borders = geo.union_all(geo.boundary(rounded))
other = geo.line_merge(borders - croatia)
neighbors = geo.simplify(other, tolerance=0.1)
assert neighbors.is_simple
assert (neighbors & croatia).equals(other & croatia)
assert (neighbors & croatia).length == 0

Path("src/outlines.js").write_text(f"""\
// Simplified from World Bank Official Boundaries (Admin 0), CC BY 4.0.
// https://datacatalog.worldbank.org/search/dataset/0038272/world-bank-official-boundaries
// https://creativecommons.org/licenses/by/4.0/
// Regenerate with `uv run generate-outlines.py`.

export const outlinePaths = {{
    scale: {1 / GRID},
    croatia:
        "{svg_path(croatia)}",
    neighbors:
        "{svg_path(neighbors)}",
}};
""")
