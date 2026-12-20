# Turn the routing output into the data files the map page loads.
#
# usage:  python assemble_page_data.py WORK_DIRECTORY PAGE_DIRECTORY
#
# Writes into PAGE_DIRECTORY/data:
#   tracts.json    one record per tract: ids, names, population, routing point, simplified outline
#   subway.json    one polyline per subway route (for orientation) and the station list
#   p50.png        N x N 8-bit greyscale PNG, row = origin tract, column = destination tract,
#                  pixel value = median minutes (255 = none). PNG because it is lossless, compressed,
#                  and a file type any static host will serve; the page inflates it itself.
#   p90.png        same layout, 90th percentile over the departure minutes

import glob
import io
import json
import os
import struct
import sys
import zipfile
import zlib

import geopandas
import numpy
import pandas
import shapely

work_directory, page_directory = sys.argv[1], sys.argv[2]
os.makedirs(f"{page_directory}/data", exist_ok=True)
COORDINATE_SCALE = 1e5  # outlines are stored as integer 1e-5 degrees (about 1 m)

# ---- tract records -----------------------------------------------------------------
tracts_table = pandas.read_csv(f"{work_directory}/out/tracts.csv", dtype={"geoid": str, "ctlabel": str})
outlines = geopandas.read_file(f"{work_directory}/geo/tracts.geojson").sort_values("geoid").reset_index(drop=True)
assert list(outlines["geoid"]) == list(tracts_table["geoid"])  # same order as the matrix rows
simplified = outlines.geometry.to_crs("EPSG:2263").simplify(30, preserve_topology=True).to_crs("EPSG:4326")  # 30 ft tolerance

tract_lines = []
for position in range(len(tracts_table)):
    record = tracts_table.iloc[position]
    polygons = simplified.iloc[position]
    polygons = list(polygons.geoms) if polygons.geom_type == "MultiPolygon" else [polygons]
    rings = [numpy.round(numpy.asarray(polygon.exterior.coords) * COORDINATE_SCALE).astype(int).ravel().tolist() for polygon in polygons]
    tract_lines.append(
        json.dumps(
            {
                "geoid": record["geoid"],
                "boro": record["boroname"],
                "nta": record["ntaname"],
                "label": record["ctlabel"],
                "pop": int(record["population"]),
                "lon": float(record["longitude"]),
                "lat": float(record["latitude"]),
                "rings": rings,
            },
            separators=(",", ":"),
        )
    )
tracts_file = open(f"{page_directory}/data/tracts.json", "w")
tracts_file.write("[\n" + ",\n".join(tract_lines) + "\n]\n")
tracts_file.close()

# ---- subway lines and stations, for orientation only -----------------------------------
subway_feed = zipfile.ZipFile(f"{work_directory}/gtfs/gtfs_subway.zip")
routes = pandas.read_csv(io.BytesIO(subway_feed.read("routes.txt")), dtype=str)
trips = pandas.read_csv(io.BytesIO(subway_feed.read("trips.txt")), dtype=str)
shapes = pandas.read_csv(io.BytesIO(subway_feed.read("shapes.txt")), dtype={"shape_id": str})
stops = pandas.read_csv(io.BytesIO(subway_feed.read("stops.txt")), dtype=str)

shape_point_counts = shapes.groupby("shape_id").size()
subway_records = []
for route_id, route_trips in trips.dropna(subset=["shape_id"]).groupby("route_id"):
    longest_shape = shape_point_counts[route_trips["shape_id"].unique()].idxmax()  # the full-length pattern
    shape_points = shapes[shapes["shape_id"] == longest_shape].sort_values("shape_pt_sequence")
    line = shapely.LineString(shape_points[["shape_pt_lon", "shape_pt_lat"]].to_numpy()).simplify(0.00008)
    route_color = routes.loc[routes["route_id"] == route_id, "route_color"].iloc[0]
    subway_records.append(
        {
            "kind": "line",
            "route": route_id,
            "color": "#" + (route_color if isinstance(route_color, str) else "808183"),
            "points": numpy.round(numpy.asarray(line.coords) * COORDINATE_SCALE).astype(int).ravel().tolist(),
        }
    )
stations = stops[stops["location_type"] == "1"]
for position in range(len(stations)):
    station = stations.iloc[position]
    subway_records.append({"kind": "station", "name": station["stop_name"], "lon": float(station["stop_lon"]), "lat": float(station["stop_lat"])})
subway_file = open(f"{page_directory}/data/subway.json", "w")
subway_file.write("[\n" + ",\n".join(json.dumps(record, separators=(",", ":")) for record in subway_records) + "\n]\n")
subway_file.close()

# ---- travel time matrices ----------------------------------------------------------
for percentile in [50, 90]:
    chunk_files = sorted(glob.glob(f"{work_directory}/out/chunk_*_p{percentile}.npy"))
    matrix = numpy.concatenate([numpy.load(chunk_file) for chunk_file in chunk_files], axis=0)
    print(f"p{percentile}: {matrix.shape}, {len(chunk_files)} chunks, unreachable share {(matrix == 255).mean():.3f}")
    if matrix.shape[0] != matrix.shape[1]:
        print("  routing run is not finished yet; matrix not written")
        continue
    # PNG scanlines: one filter byte, then the row. Filter 2 ("Up") stores each row minus the row above,
    # which compresses well here because neighbouring tracts have similar travel times.
    row_above = numpy.vstack([numpy.zeros((1, matrix.shape[1]), dtype=numpy.uint8), matrix[:-1]])
    scanlines = numpy.hstack([numpy.full((matrix.shape[0], 1), 2, dtype=numpy.uint8), matrix - row_above])  # uint8 wraps mod 256, as PNG expects
    png_chunks = [
        (b"IHDR", struct.pack(">IIBBBBB", matrix.shape[1], matrix.shape[0], 8, 0, 0, 0, 0)),  # 8-bit greyscale, no interlace
        (b"IDAT", zlib.compress(scanlines.tobytes(), 9)),
        (b"IEND", b""),
    ]
    png_file = open(f"{page_directory}/data/p{percentile}.png", "wb")
    png_file.write(b"\x89PNG\r\n\x1a\n")
    for chunk_type, chunk_body in png_chunks:
        png_file.write(struct.pack(">I", len(chunk_body)) + chunk_type + chunk_body + struct.pack(">I", zlib.crc32(chunk_type + chunk_body)))
    png_file.close()
print({name: os.path.getsize(f"{page_directory}/data/{name}") for name in sorted(os.listdir(f"{page_directory}/data"))})
