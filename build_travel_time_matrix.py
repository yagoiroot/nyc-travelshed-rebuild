# Tract-to-tract transit travel times for NYC, AM peak, from current GTFS schedules.
#
# usage:  python build_travel_time_matrix.py WORK_DIRECTORY [MAX_CHUNKS_THIS_RUN]
#
# WORK_DIRECTORY must contain:
#   gtfs/*.zip                   GTFS feeds (flat zips, one per agency)
#   osm/NewYork.osm.pbf          OpenStreetMap extract covering the five boroughs
#   geo/tracts.geojson           NYC 2020 census tracts (NYC Open Data 63ge-mke6)
#   geo/cenpop_tr36.txt          Census 2020 centers of population, NY tracts
#   r5-v7.5.1-r5py-all.jar       R5 routing engine build that r5py 1.1.x expects
#
# Output (WORK_DIRECTORY/out): one .npy per chunk of origins and percentile, shape
# (origins_in_chunk, all_tracts), minutes as uint8, 255 = not reachable in 120 min.
# The run is resumable: chunks that already exist on disk are skipped.

import datetime
import glob
import os
import sys
import time

import geopandas
import numpy
import pandas
import shapely

work_directory = sys.argv[1]
max_chunks_this_run = int(sys.argv[2]) if len(sys.argv) > 2 else 10**6
del sys.argv[1:]  # r5py parses sys.argv itself, so hand it only its own options
sys.argv.extend(["--max-memory", "5G", "--r5-classpath", f"{work_directory}/r5-v7.5.1-r5py-all.jar"])
import r5py  # noqa: E402  (must come after the sys.argv edits above)

SERVICE_DATE = datetime.datetime(2026, 12, 17, 7, 0)  # Thursday; first weekday every feed covers
DEPARTURE_WINDOW = datetime.timedelta(hours=2)  # one routing run per departure minute, 7:00-8:59
PERCENTILES = [50, 90]  # over the 120 departure minutes
MAX_TRIP_MINUTES = 120
UNREACHABLE = 255
ORIGINS_PER_CHUNK = 60

# ---- origin/destination points: one per census tract --------------------------------
tracts = geopandas.read_file(f"{work_directory}/geo/tracts.geojson").sort_values("geoid").reset_index(drop=True)

population_centers = pandas.read_csv(f"{work_directory}/geo/cenpop_tr36.txt", dtype=str, encoding="utf-8-sig")
population_centers["geoid"] = population_centers["STATEFP"] + population_centers["COUNTYFP"] + population_centers["TRACTCE"]
tracts = tracts.merge(population_centers[["geoid", "POPULATION", "LATITUDE", "LONGITUDE"]], on="geoid", how="left")
tracts["population"] = tracts["POPULATION"].fillna("0").astype(int)

population_weighted_point = geopandas.points_from_xy(tracts["LONGITUDE"].astype(float), tracts["LATITUDE"].astype(float))
point_inside_polygon = tracts.geometry.representative_point()  # fallback: guaranteed to lie on land in the tract
use_population_point = (tracts["population"] > 0) & tracts.geometry.contains(geopandas.GeoSeries(population_weighted_point, crs=tracts.crs))
tract_points = geopandas.GeoDataFrame(
    {"id": tracts["geoid"]},
    geometry=[population_weighted_point[i] if use_population_point[i] == True else point_inside_polygon[i] for i in range(len(tracts))],
    crs="EPSG:4326",
)
os.makedirs(f"{work_directory}/out", exist_ok=True)
tracts_table = tracts[["geoid", "boroname", "ntaname", "ctlabel", "population"]].copy()
tracts_table["longitude"] = tract_points.geometry.x.round(6)
tracts_table["latitude"] = tract_points.geometry.y.round(6)
tracts_table.to_csv(f"{work_directory}/out/tracts.csv", index=False)
print(f"{len(tract_points)} tracts; {int(use_population_point.sum())} use the population-weighted centre", flush=True)

# ---- street + transit network ----------------------------------------------------
build_started = time.time()
transport_network = r5py.TransportNetwork(f"{work_directory}/osm/NewYork.osm.pbf", sorted(glob.glob(f"{work_directory}/gtfs/*.zip")))
print(f"network built in {time.time() - build_started:.0f} s", flush=True)

# ---- travel times, one chunk of origins at a time -------------------------------------
tract_position = {geoid: position for position, geoid in enumerate(tract_points["id"])}
chunks_done_this_run = 0
for chunk_start in range(0, len(tract_points), ORIGINS_PER_CHUNK):
    chunk_file = f"{work_directory}/out/chunk_{chunk_start:05d}_p{PERCENTILES[-1]}.npy"  # last file written per chunk
    if os.path.exists(chunk_file) == True:
        continue
    if chunks_done_this_run >= max_chunks_this_run:
        break
    chunk_started = time.time()
    chunk_origins = tract_points.iloc[chunk_start : chunk_start + ORIGINS_PER_CHUNK]
    travel_times = r5py.TravelTimeMatrix(
        transport_network,
        origins=chunk_origins,
        destinations=tract_points,
        departure=SERVICE_DATE,
        departure_time_window=DEPARTURE_WINDOW,
        percentiles=PERCENTILES,
        transport_modes=[r5py.TransportMode.TRANSIT, r5py.TransportMode.WALK],
        max_time=datetime.timedelta(minutes=MAX_TRIP_MINUTES),
        speed_walking=4.5,  # km/h, same as NYC Planning's 2026 mobility maps
        max_public_transport_rides=4,  # i.e. up to 3 transfers
    )
    row = travel_times["from_id"].map(tract_position).to_numpy() - chunk_start
    column = travel_times["to_id"].map(tract_position).to_numpy()
    for percentile in PERCENTILES:
        minutes = travel_times[f"travel_time_p{percentile}"].to_numpy(dtype=float)
        chunk_matrix = numpy.full((len(chunk_origins), len(tract_points)), UNREACHABLE, dtype=numpy.uint8)
        reachable = numpy.isfinite(minutes) & (minutes <= MAX_TRIP_MINUTES)
        chunk_matrix[row[reachable], column[reachable]] = minutes[reachable].astype(numpy.uint8)
        numpy.save(f"{work_directory}/out/chunk_{chunk_start:05d}_p{percentile}.npy", chunk_matrix)
    chunks_done_this_run += 1
    print(f"origins {chunk_start}-{chunk_start + len(chunk_origins) - 1}: {time.time() - chunk_started:.0f} s", flush=True)
print("finished this run", flush=True)
