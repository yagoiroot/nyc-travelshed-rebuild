// NYC transit travelshed map, laid out and coloured like NYC Planning's Transit Travelshed tool.
// Data files (see the About notes on the page):
//   data/tracts.json   one record per census tract, in matrix order
//   data/subway.json   subway polylines and stations, drawn only for orientation
//   data/p50.png       N x N greyscale PNG used as a compressed byte matrix: row = origin, column = destination,
//                      pixel value = median minutes, 255 = not reachable
//   data/p90.png       same layout, 90th percentile over the 120 departure minutes
// The map itself is MapLibre GL (the open fork of the Mapbox GL version the official tool uses) over a keyless
// light basemap; if the basemap cannot be fetched the tracts are drawn on a plain background instead.

const UNREACHABLE = 255;
const BAND_EDGES = [10, 20, 30, 40, 50, 60, 70, 80, 90, 120]; // last minute of each band, as in the official tool
const BAND_LABELS = ['1 - 10', '11 - 20', '21 - 30', '31 - 40', '41 - 50', '51 - 60', '61 - 70', '71 - 80', '81 - 90', '91 - 120'];
const BAND_COLORS = [
  'rgba(44, 89, 133, 0.8)', 'rgba(52, 126, 161, 0.8)', 'rgba(75, 165, 186, 0.8)',       // these six are the official tool's
  'rgba(126, 193, 202, 0.8)', 'rgba(161, 213, 210, 0.8)', 'rgba(188, 228, 216, 0.8)',
  'rgba(208, 235, 207, 0.8)', 'rgba(225, 240, 197, 0.8)', 'rgba(240, 243, 188, 0.8)', 'rgba(251, 241, 178, 0.8)', // 61-120: the ramp carried on
];
const TRACT_OUTLINE_UNSELECTED = 'rgba(217, 107, 39, 0.5)'; // the official orange, shown until an anchor is chosen
const TRACT_OUTLINE_SELECTED = 'rgba(0, 0, 0, 0.1)';
const LAND = 'rgb(246, 246, 244)', WATER = 'rgb(202, 210, 211)'; // Mapbox Light's land and water
const BASEMAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const START_VIEW = { center: [-73.9469, 40.7121], zoom: 9.5 }; // the official tool's opening view
const COORDINATE_SCALE = 1e5;
const EXAMPLE_POINTS = { anchor: [-73.9772, 40.7527], a: [-73.9214, 40.7667], b: [-73.9580, 40.6706] }; // Grand Central, Astoria, Crown Heights

const statusBox = document.getElementById('status');

let tracts = [];          // records from tracts.json plus .bounds
let stations = [];        // {name, lon, lat}
let matrices = { p50: null, p90: null };
let tractCount = 0;
let geoidToIndex = new Map();
let map = null, popup = null, mapHasLabels = false;
let markers = {};         // anchor, a, b -> maplibregl.Marker
let shownBand = null, shownPicked = null; // what each tract currently shows, so only changes are sent to the map

const state = { anchor: -1, a: -1, b: -1, direction: 'to', statistic: 'p50', clickMode: 'anchor' };
let hoveredTract = -1;

const escapeHtml = text => String(text).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));

// ---------- data access ----------
function minutesBetween(origin, destination, statistic) {
  const matrix = matrices[statistic];
  if (!matrix || origin < 0 || destination < 0) return null;
  return matrix[origin * tractCount + destination];
}
function minutesForTract(tractIndex) { // relative to the anchor, in the direction being shown
  return state.direction === 'to'
    ? minutesBetween(tractIndex, state.anchor, state.statistic)
    : minutesBetween(state.anchor, tractIndex, state.statistic);
}
function bandOf(minutes) {
  if (minutes === null || minutes === UNREACHABLE) return -1;
  for (let band = 0; band < BAND_EDGES.length; band++) if (minutes <= BAND_EDGES[band] || band === BAND_EDGES.length - 1) return band;
  return -1;
}
const formatMinutes = minutes => (minutes === null ? '…' : minutes === UNREACHABLE ? 'over 120' : String(minutes));
const tractName = index => index < 0 ? 'not set' : `${tracts[index].nta}`;
const tractDetail = index => index < 0 ? '' : `${tracts[index].boro} · tract ${tracts[index].label} · ${tracts[index].pop.toLocaleString()} residents`;
const haveTimes = () => matrices[state.statistic] !== null && state.anchor >= 0;

// ---------- map ----------
async function loadBasemapStyle() {
  try {
    if (new URLSearchParams(location.search).get('basemap') === 'none') throw new Error('switched off with ?basemap=none');
    const response = await fetch(BASEMAP_STYLE_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const style = await response.json();
    for (const layer of style.layers) { // nudge the open basemap to Mapbox Light's land and water
      if (layer.type === 'background') layer.paint = { ...layer.paint, 'background-color': LAND };
      if (layer.type === 'fill' && layer['source-layer'] === 'water') layer.paint = { ...layer.paint, 'fill-color': WATER };
      if (layer.type === 'symbol' && layer['source-layer'] === 'water_name') layer.paint = { ...layer.paint, 'text-color': 'rgb(120, 136, 138)' };
    }
    mapHasLabels = Boolean(style.glyphs);
    return style;
  } catch (error) {
    console.warn(`Basemap not available (${error.message}); drawing tracts on a plain background.`);
    return { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': WATER } }] };
  }
}

function createMap(style, tractFeatures, tractPoints, subwayFeatures, stationFeatures) {
  const plainBackground = Object.keys(style.sources).length === 0;
  map = new maplibregl.Map({
    container: 'mainmap',
    style,
    hash: true, // keeps the map view in the address, as the official tool does
    attributionControl: { customAttribution: '<b><a href="#about" data-open-about>Detailed Methodology</a></b>' },
    center: START_VIEW.center,
    zoom: START_VIEW.zoom,
  });
  popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, closeOnMove: false, anchor: 'bottom', offset: 0, maxWidth: 'none' });

  return new Promise(resolve => map.once('style.load', () => { // not 'load': that waits for basemap tiles, the tracts need not
    map.addControl(new maplibregl.FullscreenControl({ container: document.body }), 'bottom-left');
    map.addControl(new maplibregl.NavigationControl({ showCompass: true, showZoom: true, visualizePitch: true }), 'bottom-left');

    // travel time fill; tracts without a time stay see-through (or land-coloured when there is no basemap)
    const fillColor = ['match', ['to-string', ['feature-state', 'band']]]; // as text, so a tract with no band yet is just "no match"
    BAND_COLORS.forEach((color, band) => fillColor.push(String(band), color));
    fillColor.push(plainBackground ? LAND : 'rgba(217, 107, 39, 0)');
    map.addSource('tracts', { type: 'geojson', data: { type: 'FeatureCollection', features: tractFeatures } });
    map.addLayer({ id: 'travelshed', type: 'fill', source: 'tracts', paint: { 'fill-color': fillColor, 'fill-outline-color': 'rgba(0, 0, 0, 0.1)' } });
    map.addLayer({ id: 'tract-outline', type: 'line', source: 'tracts', paint: { 'line-color': TRACT_OUTLINE_UNSELECTED, 'line-width': 1 } });

    map.addSource('subway', { type: 'geojson', data: { type: 'FeatureCollection', features: subwayFeatures } });
    map.addLayer({ id: 'subwayline', type: 'line', source: 'subway', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': 'rgba(150, 150, 150, 1)', 'line-width': 1.5 } });
    map.addSource('stations', { type: 'geojson', data: { type: 'FeatureCollection', features: stationFeatures } });
    map.addLayer({ id: 'stations', type: 'circle', source: 'stations', minzoom: 12, paint: { 'circle-radius': 3, 'circle-color': '#fff', 'circle-stroke-color': 'rgba(150, 150, 150, 1)', 'circle-stroke-width': 1.5 } });

    // black 2px outline on the hovered tract and on the anchor and pins
    const emphasised = ['any', ['boolean', ['feature-state', 'hover'], false], ['boolean', ['feature-state', 'picked'], false]];
    map.addLayer({ id: 'tract-emphasis', type: 'line', source: 'tracts', paint: { 'line-color': 'rgba(0, 0, 0, 1)', 'line-width': 2, 'line-opacity': ['case', emphasised, 1, 0] } });

    if (mapHasLabels) {
      map.addSource('tract-points', { type: 'geojson', data: { type: 'FeatureCollection', features: tractPoints } });
      map.addLayer({
        id: 'tract-label', type: 'symbol', source: 'tract-points', minzoom: 12,
        layout: { 'text-field': ['get', 'label'], 'text-size': 12, 'text-font': ['Noto Sans Regular'], 'text-allow-overlap': false, 'text-anchor': 'center' },
        paint: { 'text-color': 'rgba(0, 0, 0, 0.8)' },
      });
    }

    map.on('mousemove', 'travelshed', event => {
      map.getCanvas().style.cursor = 'pointer';
      showPopup(event.features[0].id - 1, event.lngLat);
    });
    map.on('mouseleave', 'travelshed', () => {
      map.getCanvas().style.cursor = '';
      setHovered(-1);
      popup.remove();
    });
    map.on('click', 'travelshed', event => {
      const clicked = event.features[0].id - 1;
      state[state.clickMode] = clicked;
      refresh();
      showPopup(clicked, event.lngLat);
    });
    resolve();
  }));
}

function setHovered(tractIndex) {
  if (tractIndex === hoveredTract) return;
  if (hoveredTract >= 0) map.setFeatureState({ source: 'tracts', id: hoveredTract + 1 }, { hover: false });
  hoveredTract = tractIndex;
  if (hoveredTract >= 0) map.setFeatureState({ source: 'tracts', id: hoveredTract + 1 }, { hover: true });
}

function paintMap() {
  if (!shownBand) return; // map not ready yet
  const coloured = haveTimes();
  const picked = new Set([state.anchor, state.a, state.b].filter(index => index >= 0));
  for (let index = 0; index < tractCount; index++) {
    const band = coloured ? bandOf(minutesForTract(index)) : -1, isPicked = picked.has(index);
    if (band === shownBand[index] && isPicked === Boolean(shownPicked[index])) continue;
    shownBand[index] = band;
    shownPicked[index] = isPicked ? 1 : 0;
    map.setFeatureState({ source: 'tracts', id: index + 1 }, { band, picked: isPicked });
  }
  // as in the official tool: orange tract outlines invite a selection, then fade to grey once one is made
  map.setPaintProperty('tract-outline', 'line-color', state.anchor >= 0 ? TRACT_OUTLINE_SELECTED : TRACT_OUTLINE_UNSELECTED);
  if (mapHasLabels) { // every tract is labelled until something is selected, then only the selected ones (below their markers)
    map.setFilter('tract-label', picked.size > 0 ? ['in', ['get', 'index'], ['literal', [...picked]]] : null);
    map.setLayoutProperty('tract-label', 'text-anchor', picked.size > 0 ? 'top' : 'center');
    map.setLayoutProperty('tract-label', 'text-offset', picked.size > 0 ? [0, 1.1] : [0, 0]);
  }
  for (const [key, label] of [['a', 'A'], ['b', 'B'], ['anchor', '★']]) {
    if (!markers[key]) {
      const element = document.createElement('div');
      element.className = key === 'anchor' ? 'pin anchor' : 'pin';
      element.textContent = label;
      markers[key] = new maplibregl.Marker({ element });
    }
    if (state[key] >= 0) markers[key].setLngLat([tracts[state[key]].lon, tracts[state[key]].lat]).addTo(map);
    else markers[key].remove();
  }
}

function showPopup(tractIndex, lngLat) {
  setHovered(tractIndex);
  const tract = tracts[tractIndex];
  const lines = [`<b>${escapeHtml(tract.nta)}</b>`, `<b>Census Tract: </b><span>${escapeHtml(tract.geoid)}</span> <span class="soft">(${escapeHtml(tract.boro)}, tract ${escapeHtml(tract.label)})</span>`];
  const withUnit = minutes => minutes === UNREACHABLE ? 'over 120 mins' : `${minutes} mins`;
  if (tractIndex === state.anchor) lines.push('<span>This is the anchor ★.</span>');
  else if (minutesBetween(tractIndex, state.anchor, 'p50') !== null) {
    lines.push('<b>AM Peak Transit Travel Time</b>');
    for (const [words, origin, destination] of [['To', tractIndex, state.anchor], ['From', state.anchor, tractIndex]]) {
      lines.push(`<b>${words} ★: </b><span>${withUnit(minutesBetween(origin, destination, 'p50'))}</span> <span class="soft">(90th percentile: ${formatMinutes(minutesBetween(origin, destination, 'p90'))})</span>`);
    }
  }
  let nearestStation = null, nearestMetres = Infinity;
  const metresPerDegree = 111200, longitudeShrink = Math.cos(tract.lat * Math.PI / 180);
  for (const station of stations) {
    const metres = Math.hypot((station.lon - tract.lon) * longitudeShrink, station.lat - tract.lat) * metresPerDegree;
    if (metres < nearestMetres) { nearestMetres = metres; nearestStation = station; }
  }
  if (nearestStation && nearestMetres < 1200) lines.push(`<b>Nearest Subway: </b><span>${escapeHtml(nearestStation.name)}, about ${Math.round(nearestMetres / 50) * 50} m</span>`);
  popup.setLngLat(lngLat).setHTML(lines.join('<br>')).addTo(map);
}

// ---------- panels ----------
function renderChart(population) { // bar chart sized and set out like the official tool's Plotly charts
  const width = 300, height = 200, left = 34, top = 25, bottom = 46;
  const plotWidth = width - left, plotHeight = height - top - bottom, slot = plotWidth / BAND_EDGES.length;
  const largest = Math.max(1, ...population.slice(0, BAND_EDGES.length));
  const axisTop = largest * 1.12; // headroom for the figure above the tallest bar
  const step = [1e3, 2e3, 5e3, 1e4, 2e4, 5e4, 1e5, 2e5, 5e5, 1e6, 2e6].find(candidate => axisTop / candidate <= 3.5) || 5e6;
  const axisLabel = value => value === 0 ? '0' : step >= 1e5 && largest >= 1e6 ? `${value / 1e6}M` : `${value / 1e3}k`;
  const barLabel = value => value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${Math.round(value / 1e3)}k` : String(value);
  let svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Population accessible by travel time band">`;
  svg += `<text x="${left + plotWidth / 2}" y="15" text-anchor="middle" font-size="14" font-weight="bold">Population Accessible by Travel Time</text>`;
  for (let value = 0; value <= axisTop; value += step) {
    svg += `<text x="${left - 4}" y="${top + plotHeight - value / axisTop * plotHeight + 4}" text-anchor="end" font-size="12">${axisLabel(value)}</text>`;
  }
  BAND_EDGES.forEach((edge, band) => {
    const barHeight = population[band] / axisTop * plotHeight, x = left + slot * band + slot * 0.1, y = top + plotHeight - barHeight, middle = x + slot * 0.4;
    svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(slot * 0.8).toFixed(1)}" height="${barHeight.toFixed(1)}" fill="${BAND_COLORS[band]}"><title>${BAND_LABELS[band]} mins: ${population[band].toLocaleString()} residents</title></rect>`;
    if (haveTimes()) svg += `<text x="${middle.toFixed(1)}" y="${(y - 3).toFixed(1)}" text-anchor="middle" font-size="9">${barLabel(population[band])}</text>`;
    svg += `<text transform="translate(${(middle + 4).toFixed(1)},${top + plotHeight + 5}) rotate(-90)" text-anchor="end" font-size="12">${BAND_LABELS[band].replace(/ /g, '')}</text>`;
  });
  document.getElementById('popchart').innerHTML = svg + '</svg>';
}

function renderPanel() {
  const placesBox = document.getElementById('places');
  const rows = [['pin anchor', '★', state.anchor], ['pin', 'A', state.a], ['pin', 'B', state.b]];
  placesBox.innerHTML = '';
  for (const [badgeClass, label, tractIndex] of rows) {
    const row = document.createElement('div');
    row.className = 'place';
    row.innerHTML = `<span class="${badgeClass}">${label}</span><span></span><small></small>`;
    row.children[1].textContent = tractName(tractIndex);
    row.children[2].textContent = tractDetail(tractIndex);
    placesBox.append(row);
  }

  const table = document.getElementById('compare-table');
  const cell = (origin, destination, statistic) => formatMinutes(minutesBetween(origin, destination, statistic));
  const pinRow = (label, pin) => `<tr><td>${label}</td><td>${cell(pin, state.anchor, 'p50')}</td><td>${cell(pin, state.anchor, 'p90')}</td><td>${cell(state.anchor, pin, 'p50')}</td><td>${cell(state.anchor, pin, 'p90')}</td></tr>`;
  table.innerHTML = `<tr><th></th><th colspan="2">to ★</th><th colspan="2">from ★</th></tr>
    <tr><th></th><th>median</th><th>90th</th><th>median</th><th>90th</th></tr>${pinRow('A', state.a)}${pinRow('B', state.b)}`;

  const verdict = document.getElementById('verdict');
  const timeA = state.direction === 'to' ? minutesBetween(state.a, state.anchor, state.statistic) : minutesBetween(state.anchor, state.a, state.statistic);
  const timeB = state.direction === 'to' ? minutesBetween(state.b, state.anchor, state.statistic) : minutesBetween(state.anchor, state.b, state.statistic);
  const statisticWords = state.statistic === 'p50' ? 'at the median' : 'at the 90th percentile';
  const directionWords = state.direction === 'to' ? 'going to the anchor' : 'coming from the anchor';
  if (state.anchor < 0) verdict.textContent = 'Click a census tract to make it the anchor.';
  else if (timeA === null || timeB === null) verdict.textContent = state.a < 0 || state.b < 0 ? 'Pin two tracts to compare them.' : '';
  else if (timeA === UNREACHABLE || timeB === UNREACHABLE) verdict.textContent = 'At least one pin is more than 120 minutes from the anchor.';
  else if (timeA === timeB) verdict.textContent = `A and B are level ${statisticWords}, ${directionWords}: ${timeA} min each.`;
  else verdict.textContent = `${timeA < timeB ? 'A' : 'B'} is ${Math.abs(timeA - timeB)} min closer ${statisticWords}, ${directionWords} (${Math.min(timeA, timeB)} vs ${Math.max(timeA, timeB)} min).`;

  // right-hand panel: the official tool's "tract for selection" box until an anchor exists, then legend, chart and totals
  document.getElementById('legend1').hidden = state.anchor >= 0;
  document.getElementById('legend2').hidden = state.anchor < 0;
  document.getElementById('legend-heading').textContent = `AM Peak Transit Travel Time ${state.direction === 'to' ? 'to' : 'from'} Census Tract`;
  document.getElementById('legend-unit').textContent = `(mins, ${state.statistic === 'p50' ? 'median' : '90th percentile'})`;
  document.getElementById('selectedtract').textContent = state.anchor >= 0 ? tracts[state.anchor].geoid : '';
  const population = new Array(BAND_EDGES.length + 1).fill(0); // residents per band; the last slot is "over 120"
  const coloured = haveTimes();
  if (coloured) for (let index = 0; index < tracts.length; index++) {
    const band = bandOf(minutesForTract(index));
    population[band < 0 ? BAND_EDGES.length : band] += tracts[index].pop;
  }
  renderChart(population);
  const within = limit => population.slice(0, limit).reduce((sum, value) => sum + value, 0);
  document.getElementById('totalpop30').textContent = coloured ? within(3).toLocaleString() : '…';
  document.getElementById('totalpop').textContent = coloured ? within(6).toLocaleString() : '…';
  document.getElementById('legend-note').textContent = `(${state.statistic === 'p50' ? 'Median' : '90th percentile'} of 7 to 9 am departures, travelling ${state.direction === 'to' ? 'to' : 'from'} the anchor. Data Sources: official MTA timetables, December 2026; Census Bureau 2020 Census)`;
}

function renderLegendKeys() {
  const legend = document.getElementById('legend');
  legend.innerHTML = '';
  BAND_LABELS.forEach((label, band) => legend.insertAdjacentHTML('beforeend', `<div><span class="legend-key-fill" style="background-color:${BAND_COLORS[band]}"></span><span>${label}</span></div>`));
  legend.insertAdjacentHTML('beforeend', '<div><span class="legend-key-fill" style="border-color:rgba(0,0,0,.25)"></span><span>Over 120</span></div>');
}

// The selection lives in the address (?anchor=<geoid>&a=<geoid>&b=<geoid>&dir=from&stat=p90, next to the map view
// MapLibre keeps after the #), so a copied link reopens the same anchor, pins and options.
let addressReady = false; // not until start() has read the address, or an early click would overwrite a shared link
function writeAddress() {
  if (!addressReady) return;
  const address = new URL(location.href);
  const put = (name, value) => value === null ? address.searchParams.delete(name) : address.searchParams.set(name, value);
  const geoid = tractIndex => tractIndex >= 0 ? String(tracts[tractIndex].geoid) : null;
  put('anchor', geoid(state.anchor) ?? 'none'); // always present, so a link made after Reset does not reopen the example
  put('a', geoid(state.a));
  put('b', geoid(state.b));
  put('dir', state.direction === 'from' ? 'from' : null);
  put('stat', state.statistic === 'p90' ? 'p90' : null);
  if (address.href !== location.href) history.replaceState(history.state, '', address);
}
function readAddress() { // true if the address carried a selection
  const shared = new URLSearchParams(location.search);
  if (shared.get('dir') === 'from') state.direction = 'from';
  if (shared.get('stat') === 'p90') state.statistic = 'p90';
  if (!shared.has('anchor')) return false;
  for (const key of ['anchor', 'a', 'b']) state[key] = geoidToIndex.get(shared.get(key)) ?? -1;
  return true;
}

function refresh() { renderPanel(); paintMap(); writeAddress(); }

// ---------- controls ----------
function wireSegmented(elementId, stateKey) {
  const group = document.getElementById(elementId);
  const sync = () => group.querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.value === state[stateKey])));
  group.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    state[stateKey] = button.dataset.value;
    sync();
    refresh();
  });
  return sync;
}
const syncControls = [wireSegmented('click-mode', 'clickMode'), wireSegmented('direction', 'direction'), wireSegmented('statistic', 'statistic')];

const pressable = (element, action) => { // the Reset and Export buttons are links, as in the official tool
  element.addEventListener('click', action);
  element.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); action(); } });
};
pressable(document.getElementById('rst'), () => {
  state.anchor = state.a = state.b = -1;
  state.clickMode = 'anchor';
  syncControls.forEach(sync => sync());
  if (popup) popup.remove();
  refresh();
});
pressable(document.getElementById('exp'), () => { // the anchor's travel times to and from every tract, as a CSV file
  if (!haveTimes()) return;
  const blankIfNone = minutes => minutes === null || minutes === UNREACHABLE ? '' : minutes;
  const quoted = text => `"${String(text).replace(/"/g, '""')}"`;
  const rows = ['geoid,borough,neighbourhood,tract,population,median_minutes_to_anchor,p90_minutes_to_anchor,median_minutes_from_anchor,p90_minutes_from_anchor'];
  tracts.forEach((tract, index) => rows.push([
    tract.geoid, quoted(tract.boro), quoted(tract.nta), quoted(tract.label), tract.pop,
    blankIfNone(minutesBetween(index, state.anchor, 'p50')), blankIfNone(minutesBetween(index, state.anchor, 'p90')),
    blankIfNone(minutesBetween(state.anchor, index, 'p50')), blankIfNone(minutesBetween(state.anchor, index, 'p90')),
  ].join(',')));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([rows.join('\n') + '\n'], { type: 'text/csv' }));
  link.download = `travelshed_${tracts[state.anchor].geoid}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});

const copyButton = document.getElementById('copylink');
copyButton.addEventListener('click', async () => { // the address already holds the selection and the map view
  writeAddress();
  let copied = true;
  try { await navigator.clipboard.writeText(location.href); }
  catch { // no clipboard access (for example a page not served over https): fall back to a selected text box
    const box = Object.assign(document.createElement('textarea'), { value: location.href });
    document.body.append(box);
    box.select();
    copied = document.execCommand('copy');
    box.remove();
  }
  copyButton.textContent = copied ? 'Link copied' : 'Copy it from the address bar';
  setTimeout(() => { copyButton.textContent = 'Copy link to this view'; }, 2500);
});

const narrowScreen = matchMedia('(max-width: 820px)');
for (const button of document.querySelectorAll('.panel .toggle')) { // show or hide a panel; hidden, it shrinks to its name
  button.addEventListener('click', () => {
    const collapsed = button.parentElement.classList.toggle('collapsed');
    button.textContent = collapsed ? 'Show' : 'Hide';
    button.setAttribute('aria-expanded', String(!collapsed));
    if (collapsed || !narrowScreen.matches) return;
    for (const other of document.querySelectorAll('.panel:not(.collapsed) > .toggle')) if (other !== button) other.click(); // a phone has room for one open panel
  });
  if (narrowScreen.matches) button.click(); // on a phone the panels start hidden so the map is visible
}

document.addEventListener('click', event => { // "About" and "Detailed Methodology" open the method notes
  if (!event.target.closest('[data-open-about]')) return;
  event.preventDefault();
  document.getElementById('about').showModal();
});

let searchPlaces = []; // {name, kind, bounds: [west, south, east, north]}
const searchInput = document.getElementById('place-search'), searchResults = document.getElementById('place-results');
searchInput.addEventListener('input', () => {
  const query = searchInput.value.trim().toLowerCase();
  searchResults.innerHTML = '';
  if (query.length < 2) return;
  const matches = searchPlaces.filter(place => place.name.toLowerCase().includes(query)).slice(0, 10);
  for (const place of matches) {
    const item = document.createElement('li'), button = document.createElement('button');
    button.type = 'button';
    button.innerHTML = '<span></span> <small></small>';
    button.children[0].textContent = place.name;
    button.children[1].textContent = place.kind;
    button.addEventListener('click', () => {
      const sidePadding = map.getContainer().clientWidth > 1100 ? 380 : 40; // keep the place clear of the two panels
      map.fitBounds([[place.bounds[0], place.bounds[1]], [place.bounds[2], place.bounds[3]]], { padding: { top: 60, bottom: 60, left: sidePadding, right: sidePadding }, maxZoom: 14 });
      searchResults.innerHTML = '';
    });
    item.append(button);
    searchResults.append(item);
  }
});

// ---------- loading ----------
// The matrices are PNG files, but they are inflated here rather than drawn to a canvas:
// some browsers add noise to canvas read-back, which would silently change the minutes.
async function loadMatrix(statistic) {
  const response = await fetch(`data/${statistic}.png`);
  if (!response.ok) throw new Error(`data/${statistic}.png: HTTP ${response.status}`);
  const file = new Uint8Array(await response.arrayBuffer());
  const fileView = new DataView(file.buffer);
  const compressedParts = [];
  for (let position = 8; position < file.length;) { // after the 8-byte signature: length, type, body, checksum
    const bodyLength = fileView.getUint32(position);
    const chunkType = String.fromCharCode(...file.subarray(position + 4, position + 8));
    if (chunkType === 'IDAT') compressedParts.push(file.subarray(position + 8, position + 8 + bodyLength));
    position += 12 + bodyLength;
  }
  if (typeof DecompressionStream === 'undefined') throw new Error('this browser cannot decompress the data; try a current Chrome, Firefox or Safari');
  const inflated = new Uint8Array(await new Response(new Blob(compressedParts).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const rowLength = tractCount + 1; // one filter byte, then one byte per destination
  if (inflated.length !== tractCount * rowLength) throw new Error(`data/${statistic}.png holds ${inflated.length} bytes, expected ${tractCount * rowLength}`);
  const matrix = new Uint8Array(tractCount * tractCount);
  for (let row = 0; row < tractCount; row++) {
    const filter = inflated[row * rowLength], source = row * rowLength + 1, target = row * tractCount;
    for (let column = 0; column < tractCount; column++) {
      const left = column > 0 ? matrix[target + column - 1] : 0, above = row > 0 ? matrix[target - tractCount + column] : 0;
      if (filter > 2) throw new Error(`unexpected PNG row filter ${filter}`);
      matrix[target + column] = inflated[source + column] + (filter === 1 ? left : filter === 2 ? above : 0); // Uint8Array wraps mod 256
    }
  }
  matrices[statistic] = matrix;
}

async function start() {
  renderLegendKeys();
  try {
    if (typeof maplibregl === 'undefined') throw new Error('the map library did not load; check the internet connection');
    const [tractRecords, subwayRecords, style] = await Promise.all([
      fetch('data/tracts.json').then(response => response.json()),
      fetch('data/subway.json').then(response => response.json()),
      loadBasemapStyle(),
    ]);
    tracts = tractRecords;
    tractCount = tracts.length;
    const tractFeatures = [], tractPoints = [], neighbourhoodBounds = new Map();
    tracts.forEach((tract, index) => {
      geoidToIndex.set(String(tract.geoid), index);
      tract.bounds = [Infinity, Infinity, -Infinity, -Infinity]; // west, south, east, north
      const polygons = tract.rings.map(ring => {
        const coordinates = [];
        for (let position = 0; position < ring.length; position += 2) {
          const lon = ring[position] / COORDINATE_SCALE, lat = ring[position + 1] / COORDINATE_SCALE;
          coordinates.push([lon, lat]);
          tract.bounds = [Math.min(tract.bounds[0], lon), Math.min(tract.bounds[1], lat), Math.max(tract.bounds[2], lon), Math.max(tract.bounds[3], lat)];
        }
        return [coordinates];
      });
      // feature ids are index + 1 because the map treats an id of 0 as "no id"
      tractFeatures.push({ type: 'Feature', id: index + 1, properties: {}, geometry: { type: 'MultiPolygon', coordinates: polygons } });
      tractPoints.push({ type: 'Feature', properties: { index, label: tract.label }, geometry: { type: 'Point', coordinates: [tract.lon, tract.lat] } });
      const key = `${tract.nta}|${tract.boro}`;
      const known = neighbourhoodBounds.get(key) || [Infinity, Infinity, -Infinity, -Infinity];
      neighbourhoodBounds.set(key, [Math.min(known[0], tract.bounds[0]), Math.min(known[1], tract.bounds[1]), Math.max(known[2], tract.bounds[2]), Math.max(known[3], tract.bounds[3])]);
    });
    for (const [key, bounds] of neighbourhoodBounds) searchPlaces.push({ name: key.split('|')[0], kind: `neighbourhood, ${key.split('|')[1]}`, bounds });

    const subwayFeatures = [], stationFeatures = [];
    for (const record of subwayRecords) {
      if (record.kind === 'line') {
        const coordinates = [];
        for (let position = 0; position < record.points.length; position += 2) coordinates.push([record.points[position] / COORDINATE_SCALE, record.points[position + 1] / COORDINATE_SCALE]);
        subwayFeatures.push({ type: 'Feature', properties: { route: record.route }, geometry: { type: 'LineString', coordinates } });
      } else {
        stations.push({ name: record.name, lon: record.lon, lat: record.lat });
        stationFeatures.push({ type: 'Feature', properties: { name: record.name }, geometry: { type: 'Point', coordinates: [record.lon, record.lat] } });
        searchPlaces.push({ name: record.name, kind: 'subway station', bounds: [record.lon - 0.006, record.lat - 0.0045, record.lon + 0.006, record.lat + 0.0045] });
      }
    }
    searchPlaces.sort((first, second) => first.name.localeCompare(second.name));

    const longitudeShrink = Math.cos(40.7 * Math.PI / 180);
    const distanceTo = (tract, lon, lat) => Math.hypot((tract.lon - lon) * longitudeShrink, tract.lat - lat);
    const fromLink = readAddress();
    if (!fromLink) for (const [key, [lon, lat]] of Object.entries(EXAMPLE_POINTS)) { // example selection: nearest tract point to each place
      let best = 0;
      tracts.forEach((tract, index) => { if (distanceTo(tract, lon, lat) < distanceTo(tracts[best], lon, lat)) best = index; });
      state[key] = best;
    }
    document.getElementById('example-note').hidden = fromLink;
    addressReady = true;
    syncControls.forEach(sync => sync());
    renderPanel();

    await createMap(style, tractFeatures, tractPoints, subwayFeatures, stationFeatures);
    shownBand = new Int8Array(tractCount).fill(-2); // -2 = nothing sent yet, so the first paint sets every tract
    shownPicked = new Uint8Array(tractCount);
    statusBox.textContent = 'Loading travel times…';
    refresh();

    await loadMatrix(state.statistic);
    refresh();
    await loadMatrix(state.statistic === 'p50' ? 'p90' : 'p50');
    statusBox.textContent = '';
    refresh();
  } catch (error) {
    statusBox.textContent = `Could not load the map data (${error.message}). Reload the page to try again.`;
  }
}

start();
