# /// script
# requires-python = ">=3.10,<3.15"
# dependencies = ["shapely==2.1.2"]
# ///
"""Regenerate the station map from Natural Earth 1:10m Admin 0 Countries (public domain)."""

import json
from pathlib import Path
from urllib.request import urlopen

import shapely as geo
from shapely.geometry import shape

SOURCE = (
    "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/"
    "geojson/ne_10m_admin_0_countries.geojson"
)


def project(country):
    # Match StationMap.latLonToBase and retain whole islands within the map's padding.
    projected = geo.transform(
        country, lambda xy: (xy - [13.2, 46.7]) * [100 / 6.4, -100 / 4.5]
    )
    area = geo.box(-50, -50, 150, 150)
    return geo.MultiPolygon([p for p in geo.get_parts(projected) if p.intersects(area)])


def svg_path(lines):
    # Borders that end at a junction must stay open. Only close actual rings.
    rows = []
    for line in geo.get_parts(lines):
        points = list(line.coords)
        if line.is_closed:
            points.pop()
        row = ""
        for i, (x, y) in enumerate(points):
            command = "L" if i else "M"
            if len(row) >= 75:
                rows.append(row)
                row = ""
            row += f"{command}{x:g},{y:g}"
        rows.append(row + ("Z" if line.is_closed else ""))
    return "\n".join(rows)


with urlopen(SOURCE) as response:
    features = {
        f["properties"]["ISO_A2"]: f["geometry"] for f in json.load(response)["features"]
    }

codes = ["HR", "SI", "HU", "BA", "RS", "ME", "AT", "IT"]
countries = [project(shape(features[code])) for code in codes]

# Simplify the whole coverage together so each shared edge keeps the same vertices
# on both sides. Check that rounding for SVG hasn't introduced any crossings.
assert geo.coverage_is_valid(countries)
simplified = geo.coverage_simplify(countries, tolerance=0.08)
rounded = geo.transform(simplified, lambda xy: xy.round(2))
assert geo.is_valid(rounded).all() and geo.coverage_is_valid(rounded)

# Union dissolves duplicate segments. Croatia owns all its borders so they get
# its stroke color, and the remaining linework can be drawn in one unfilled path.
croatia = rounded[0].boundary
borders = geo.union_all(geo.boundary(rounded))
neighbors = geo.line_merge(borders - croatia)
assert (neighbors & croatia).length == 0
assert (neighbors | croatia).equals(borders)

Path("src/outlines.js").write_text(f"""\
// Natural Earth 1:10m, projected to the station map's 100 x 100 coordinate system.
// Regenerate with `uv run generate-outlines.py`.

export const outlinePaths = {{
    croatia: `
{svg_path(croatia)}
`,
    neighbors: `
{svg_path(neighbors)}
`,
}};
""")
