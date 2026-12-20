# NYC Transit Travelshed 2026

How far can you get by transit in New York City, and how many people can reach you?
This is an interactive map of morning-peak transit travel times between every pair of the
city's 2,325 census tracts, computed from the December 2026 timetables.

**Live map:** `http://www.nyc-travelshed-rebuild.com/`

![The map with Midtown as the anchor tract, coloured by travel time](preview.jpg)

Click a tract to make it the anchor and the city is coloured by travel time to it (or from
it). Pin two more tracts to compare them side by side, at the median or at the 90th
percentile of the 120 departure minutes between 7 and 9 am.

## Unofficial tool, official data

This is an independent rebuild and not a Department of City Planning product. It borrows
the look of NYC Planning's [Transit Travelshed](https://nycplanning.github.io/td-travelshed/mapbox/public/to.html)
tool, which uses the same idea with a 6 June 2018 timetable.

The data, however, is official. Every travel time is computed from the timetables the
transit agencies publish themselves, tract boundaries come from NYC Planning, and resident
counts from the 2020 Census. Nothing is estimated, surveyed or adjusted by hand, and the
scripts and steps below reproduce the numbers from the public downloads.

## Data sources and credits

| Input | Source |
|---|---|
| Subway, Staten Island Railway, local and express bus, Long Island Rail Road and Metro-North schedules | Metropolitan Transportation Authority GTFS feeds (mta.info/developers) |
| NYC Ferry schedules | NYC Ferry GTFS feed |
| Staten Island Ferry schedules | NYC Department of Transportation GTFS feed |
| Census tract boundaries (2020) | NYC Department of City Planning, via NYC Open Data |
| Tract populations and centres of population | U.S. Census Bureau, 2020 Census |
| Street network for the walking legs | © OpenStreetMap contributors, Open Database License |
| Routing | [R5](https://github.com/conveyal/r5) by Conveyal, through [r5py](https://r5py.readthedocs.io) |
| Map display | [MapLibre GL JS](https://maplibre.org); basemap by [OpenFreeMap](https://openfreemap.org), © OpenMapTiles, data from OpenStreetMap |

The code is under the MIT licence (see `LICENSE`). The files in `data/` are derived from
the sources above and stay subject to their terms; because the walking legs use
OpenStreetMap, credit OpenStreetMap contributors if you reuse the travel times.

Known gaps and caveats are listed under "Not included" at the end, and in the map's About notes.

# Rebuilding the travel time matrix

Two scripts produce the data behind the travelshed map. Run them again whenever the MTA
publishes new schedules (the bus feeds roll over quarterly).

## Requirements

- Python 3.10+ with `r5py` (1.1.x), `geopandas`, `pandas`, `numpy`, `shapely`
- Java 21
- About 6 GB of free RAM. On 2 cores the routing takes roughly 40 minutes.

## Inputs to download into a work directory

```
work/
  gtfs/        one flat .zip per feed
  osm/NewYork.osm.pbf
  geo/tracts.geojson
  geo/cenpop_tr36.txt
  r5-v7.5.1-r5py-all.jar
```

| File | Source |
|---|---|
| `gtfs/gtfs_subway.zip`, `gtfs_b`, `gtfs_bx`, `gtfs_m`, `gtfs_q`, `gtfs_si`, `gtfs_busco`, `gtfslirr`, `gtfsmnr` | `https://rrgtfsfeeds.s3.amazonaws.com/<name>.zip` (listed at mta.info/developers) |
| `gtfs/nycferry.zip` | `https://nycferry.connexionz.net/rtt/public/utility/gtfs.aspx` |
| `gtfs/siferry.zip` | `https://www.nyc.gov/html/dot/downloads/misc/siferry-gtfs.zip` (needs a browser User-Agent) |
| `osm/NewYork.osm.pbf` | `https://download.bbbike.org/osm/bbbike/NewYork/NewYork.osm.pbf` |
| `geo/tracts.geojson` | `https://data.cityofnewyork.us/api/geospatial/63ge-mke6?method=export&format=GeoJSON` |
| `geo/cenpop_tr36.txt` | `https://www2.census.gov/geo/docs/reference/cenpop2020/tract/CenPop2020_Mean_TR36.txt` |
| `r5-v7.5.1-r5py-all.jar` | `https://github.com/r5py/r5/releases/download/v7.5.1-r5py/r5-v7.5.1-r5py-all.jar` |

Two fixes were needed on the Staten Island Ferry feed before R5 would load it: move the
`.txt` files out of the subfolder to the top level of the zip, and delete the tables that
contain only a header row (`fare_attributes`, `fare_rules`, `transfers`, `frequencies`).

## Steps

1. Pick `SERVICE_DATE` in `build_travel_time_matrix.py`: an ordinary weekday that falls inside
   every feed's `calendar.txt` / `calendar_dates.txt` range. For the December 2026 feeds the
   only non-holiday-week choice was Thursday 17 December.
2. `python build_travel_time_matrix.py work` (resumable; it skips chunks already on disk).
3. `python assemble_page_data.py work page` writes `page/data/{tracts.json,subway.json,p50.png,p90.png}`
   (the two PNGs are the travel time matrices: pixel (row, column) = minutes from tract `row` to tract `column`, 255 = over 120;
   `numpy.asarray(PIL.Image.open(...))` reads them back).
4. Put `index.html` and `app.js` next to `data/` and serve the folder, e.g.
   `python -m http.server 8765` and open `http://localhost:8765/`. Opening `index.html`
   straight from disk does not work, because the page fetches its data.

## The page

`index.html` and `app.js` are laid out and coloured like NYC Planning's Transit Travelshed
tool (`nycplanning.github.io/td-travelshed`): orange banner, full-window light map, floating
white panels, and the same six blues for 1 to 60 minutes. The 61 to 120 minute bands carry
that ramp on into pale yellow. Bands are inclusive at the top, as in the official tool
(a 30 minute trip is in "21 - 30").

The About notes in the page repeat the "unofficial tool, official data" point: every travel
time comes from the agencies' own published timetables, tracts from NYC Planning, and
populations from the 2020 Census. Only the walking network (OpenStreetMap) is not a
government source. Both floating panels have a Hide / Show button.

The address always describes what is on screen, so it can be copied and shared (there is
also a "Copy link to this view" button): `?anchor=<geoid>&a=<geoid>&b=<geoid>` hold the
anchor and the two pins as 11-digit tract GEOIDs, `&dir=from` and `&stat=p90` the
non-default direction and statistic, and the part after `#` the map's zoom and centre.

The page needs an internet connection for two things, neither of which needs a key:

- MapLibre GL JS 4.7.1 from unpkg (the open fork of the Mapbox GL version the official tool uses)
- the basemap, OpenFreeMap's Positron style, recoloured in `app.js` to Mapbox Light's land and water

If the basemap cannot be fetched, or the address ends in `?basemap=none`, the tracts are
drawn on a plain background instead. The official tool's Mapbox basemap was not used
because it needs an access token.

## Not included

PATH (the public feed found had expired in June 2026), NJ Transit (login required),
AirTrain JFK, Bee-Line, NICE. Add their zips to `gtfs/` if you have them; no code change needed.
