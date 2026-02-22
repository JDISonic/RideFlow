const DEFAULT_LOCATION = { name: 'Newbury Park, CA', lat: 34.1808, lon: -118.9087 };
const FORCE_QUERY = { lat: 34.19, lon: -118.94, radiusKm: 50 };
const LIMIT_TRAILS = 20;
const TRAIL_PROVIDER = 'osm';

const state = {
  trails: [],
  filteredTrails: [],
  selectedTrail: null,
  mapCenter: [DEFAULT_LOCATION.lat, DEFAULT_LOCATION.lon],
  mapBounds: null,
  filters: {
    rideType: 'flow',
    bikeType: 'hardtail',
    difficulties: new Set(['easy', 'moderate', 'advanced', 'expert']),
    maxDistance: 35,
    maxElevation: 5000,
  },
  loading: false,
  error: null,
  compatibilityScores: new Map(),
  currentView: 'grid',
  gridScrollTop: 0,
  fetchVersion: 0,
  debug: {
    requestUrl: '',
    requestParams: {},
    statusCode: null,
    rawResponse: '',
    responseLength: 0,
    parsedCountBeforeFiltering: 0,
    afterFilteringCount: 0,
    filterSteps: {},
    mapBounds: '',
    apiKeyPresent: Boolean(window.TRAIL_API_KEY),
  },
};

const els = {
  gridView: document.getElementById('gridView'),
  mapView: document.getElementById('mapView'),
  detailView: document.getElementById('detailView'),
  gridToggle: document.getElementById('gridToggle'),
  mapToggle: document.getElementById('mapToggle'),
  trailGrid: document.getElementById('trailGrid'),
  statusBanner: document.getElementById('statusBanner'),
  statusText: document.getElementById('statusText'),
  statusRetryBtn: document.getElementById('statusRetryBtn'),
  debugPanel: document.getElementById('debugPanel'),
  openFiltersBtn: document.getElementById('openFiltersBtn'),
  filtersModal: document.getElementById('filtersModal'),
  closeFiltersBtn: document.getElementById('closeFiltersBtn'),
  closeFiltersBackdrop: document.getElementById('closeFiltersBackdrop'),
  filtersForm: document.getElementById('filtersForm'),
  distanceValue: document.getElementById('distanceValue'),
  elevationValue: document.getElementById('elevationValue'),
  searchButton: document.getElementById('searchButton'),
  detailContent: document.getElementById('detailContent'),
  backBtn: document.getElementById('backBtn'),
  locationButton: document.getElementById('locationButton'),
};

let map;
let trailPolylines = new Map();
let trailheadMarkers = new Map();
let selectedHeatmap = [];
let routePulseLayer = null;
let mapFetchDebounce;

init();

function init() {
  assertProviderConfiguration();
  initMap();
  bindEvents();
  refreshTrails('initial-load');
}


function assertProviderConfiguration() {
  if (TRAIL_PROVIDER !== 'osm' && !window.TRAIL_API_KEY) {
    throw new Error('Missing TRAIL_API_KEY environment variable.');
  }
}

function bindEvents() {
  els.gridToggle.onclick = () => switchView('grid');
  els.mapToggle.onclick = () => switchView('map');
  els.searchButton.onclick = () => refreshTrails('manual-refresh');
  els.statusRetryBtn.onclick = () => refreshTrails('error-retry-button');
  els.openFiltersBtn.onclick = () => toggleFilters(true);
  els.closeFiltersBtn.onclick = els.closeFiltersBackdrop.onclick = () => toggleFilters(false);
  els.backBtn.onclick = () => {
    state.selectedTrail = null;
    clearHeatmap();
    switchView('grid');
  };
  els.locationButton.onclick = requestUserLocation;

  els.filtersForm.addEventListener('input', () => {
    const fd = new FormData(els.filtersForm);
    state.filters.rideType = fd.get('rideType');
    state.filters.bikeType = fd.get('bikeType');
    state.filters.difficulties = new Set(fd.getAll('difficulty'));
    state.filters.maxDistance = Number(fd.get('distance'));
    state.filters.maxElevation = Number(fd.get('elevation'));
    els.distanceValue.textContent = `≤ ${state.filters.maxDistance}`;
    els.elevationValue.textContent = `≤ ${state.filters.maxElevation}`;
    console.info('[RideFlow] request filters', { ...state.filters, difficulties: [...state.filters.difficulties] });
    applyFiltersAndScores();
    renderGrid();
    renderMap();
  });
}

function initMap() {
  map = L.map('map', { zoomControl: false }).setView(state.mapCenter, 12);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; OpenStreetMap &copy; CARTO',
  }).addTo(map);

  state.mapBounds = fallbackBoundsFromCenter(state.mapCenter[0], state.mapCenter[1], 18);

  map.on('moveend', () => {
    const center = map.getCenter();
    state.mapCenter = [center.lat, center.lng];
    const bounds = map.getBounds();
    if (isValidBounds(bounds)) state.mapBounds = bounds;
    if (state.currentView === 'map') {
      clearTimeout(mapFetchDebounce);
      mapFetchDebounce = setTimeout(() => refreshTrails('map-bounds-change'), 350);
    }
  });
}

function switchView(view) {
  if (state.currentView === 'grid') state.gridScrollTop = window.scrollY;
  state.currentView = view;
  els.gridView.classList.toggle('active', view === 'grid');
  els.mapView.classList.toggle('active', view === 'map');
  els.detailView.classList.toggle('active', view === 'detail');
  els.gridToggle.classList.toggle('active', view === 'grid');
  els.mapToggle.classList.toggle('active', view === 'map');
  if (view === 'grid') requestAnimationFrame(() => window.scrollTo({ top: state.gridScrollTop }));
  if (view === 'map') setTimeout(() => map.invalidateSize(), 120);
}

function toggleFilters(show) {
  els.filtersModal.classList.toggle('hidden', !show);
}

function requestUserLocation() {
  if (!navigator.geolocation) return setStatus('Geolocation unavailable.', 'warn');
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      state.mapCenter = [coords.latitude, coords.longitude];
      state.mapBounds = fallbackBoundsFromCenter(coords.latitude, coords.longitude, 20);
      map.setView(state.mapCenter, 12);
      refreshTrails('location-change');
    },
    (error) => {
      console.error('[RideFlow] geolocation error', error);
      setStatus('Location unavailable. Continuing with current bounds.', 'warn');
    },
    { enableHighAccuracy: true, timeout: 9000 }
  );
}

async function refreshTrails(reason) {
  const requestId = ++state.fetchVersion;
  state.loading = true;
  state.error = null;
  renderLoadingSkeletons();
  setStatus(`Loading live trails (${reason})…`, 'info');

  try {
    const trails = await fetchTrailsWithRetry(3);
    if (requestId !== state.fetchVersion) return;
    state.trails = trails;
    state.debug.parsedCountBeforeFiltering = trails.length;
    console.info('[RideFlow] parsed trail count before filtering', trails.length);
    applyFiltersAndScores();
    renderGrid();
    renderMap();

    if (trails.length === 0) {
      setStatus('API returned zero trails. Showing diagnostics.', 'warn', true);
      renderDebugPanel(true);
    } else if (state.filteredTrails.length === 0) {
      setStatus('Valid API data; filters removed all trails.', 'warn');
      renderDebugPanel(true);
    } else {
      setStatus(`Loaded ${trails.length} trails (${state.filteredTrails.length} visible).`, 'info');
      renderDebugPanel(false);
    }
  } catch (error) {
    if (requestId !== state.fetchVersion) return;
    state.error = error;
    state.trails = [];
    state.filteredTrails = [];
    renderGrid();
    renderMap();
    setStatus(`Trail API failed (${error.message}). Retry available.`, 'error', true);
    renderDebugPanel(true);
  } finally {
    if (requestId === state.fetchVersion) state.loading = false;
  }
}

async function fetchTrailsWithRetry(maxAttempts) {
  let delay = 600;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fetchTrailsOnce();
    } catch (error) {
      lastError = error;
      console.error(`[RideFlow] fetch attempt ${attempt} failed`, error);
      if (attempt < maxAttempts) {
        await wait(delay);
        delay *= 2;
      }
    }
  }
  throw lastError;
}

async function fetchTrailsOnce() {
  const primaryContext = buildBoundsQueryContext();
  let ways = await fetchOverpassWays(primaryContext, 'primary-bounds');

  if (ways.length === 0) {
    console.warn('[RideFlow] primary query returned 0; trying forced known-working radius override');
    const forcedContext = buildRadiusQueryContext(FORCE_QUERY.lat, FORCE_QUERY.lon, FORCE_QUERY.radiusKm);
    ways = await fetchOverpassWays(forcedContext, 'forced-radius-override');
  }

  const deduped = [...new Map(ways.map((way) => [way.id, way])).values()].slice(0, LIMIT_TRAILS);
  console.info('[RideFlow] raw trail count before hydration', deduped.length);
  if (deduped[0]) console.info('[RideFlow] first trail object schema', deduped[0]);

  const trails = [];
  for (const way of deduped) {
    try {
      const trail = await hydrateTrail(way);
      if (trail.distanceMiles >= 0.5) trails.push(trail);
    } catch (error) {
      console.warn('[RideFlow] hydration skipped trail', { id: way.id, error: error.message });
    }
  }
  return trails;
}

function buildBoundsQueryContext() {
  const b = state.mapBounds && isValidBounds(state.mapBounds)
    ? state.mapBounds
    : fallbackBoundsFromCenter(state.mapCenter[0], state.mapCenter[1], 18);

  const south = b.getSouth().toFixed(6);
  const west = b.getWest().toFixed(6);
  const north = b.getNorth().toFixed(6);
  const east = b.getEast().toFixed(6);
  const query = `[out:json][timeout:25];(way["highway"~"path|track"](${south},${west},${north},${east});way["mtb:scale"](${south},${west},${north},${east}););out tags geom;`;
  return { type: 'bounds', south, west, north, east, query };
}

function buildRadiusQueryContext(lat, lon, radiusKm) {
  const radiusM = Math.round(radiusKm * 1000);
  const query = `[out:json][timeout:25];(way(around:${radiusM},${lat},${lon})["highway"~"path|track"];way(around:${radiusM},${lat},${lon})["mtb:scale"];);out tags geom;`;
  return { type: 'radius', lat, lon, radiusKm, query };
}

async function fetchOverpassWays(context, mode) {
  const requestUrl = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(context.query)}`;
  state.debug.requestUrl = requestUrl;
  state.debug.requestParams = {
    mode,
    mapCenter: state.mapCenter,
    filters: { ...state.filters, difficulties: [...state.filters.difficulties] },
    ...context,
  };
  state.debug.mapBounds = context.type === 'bounds'
    ? `${context.south},${context.west},${context.north},${context.east}`
    : `radius(${context.radiusKm}km) @ ${context.lat},${context.lon}`;

  console.info('[RideFlow] full API request URL', requestUrl);
  console.info('[RideFlow] request params', state.debug.requestParams);

  const response = await fetch(requestUrl, { method: 'GET' });
  state.debug.statusCode = response.status;
  console.info('[RideFlow] response status code', response.status);

  const raw = await response.text();
  state.debug.rawResponse = raw.slice(0, 2000);
  state.debug.responseLength = raw.length;
  console.info('[RideFlow] raw response body', raw.slice(0, 1200));

  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const parsed = JSON.parse(raw);
  const ways = (parsed.elements || []).filter((e) => e.type === 'way' && e.geometry?.length > 8);
  console.info('[RideFlow] parsed trail count BEFORE filtering', ways.length);
  return ways;
}

async function hydrateTrail(way) {
  const coordinates = way.geometry.map((g) => [g.lon, g.lat]);
  const sampleCoords = sampleCoordinates(coordinates, 28);
  let elevations = [];
  try {
    elevations = await fetchElevations(sampleCoords);
  } catch (error) {
    console.warn('[RideFlow] elevation unavailable, continuing with flat profile', { id: way.id, error: error.message });
    elevations = sampleCoords.map(() => 0);
  }
  const segmentGrades = computeSegmentGrades(sampleCoords, elevations);
  const distanceMiles = computeDistanceMiles(coordinates);
  const elevationGainFeet = computeElevationGainFeet(elevations);
  const avgGrade = segmentGrades.reduce((sum, g) => sum + g, 0) / Math.max(segmentGrades.length, 1);
  const difficulty = mapDifficulty(way.tags['mtb:scale'], way.tags.sac_scale, elevationGainFeet, distanceMiles);
  const photos = await getTrailPhotos(way.tags, coordinates[0][1], coordinates[0][0]);

  console.info('[RideFlow] elevation computation', { id: way.id, sampleCount: sampleCoords.length, averageGrade: avgGrade });

  return {
    id: way.id,
    name: way.tags.name || `Trail ${way.id}`,
    geometry: { type: 'LineString', coordinates },
    trailhead: { lat: coordinates[0][1], lng: coordinates[0][0] },
    photos,
    elevations,
    segmentGrades,
    distanceMiles,
    elevationGainFeet,
    averageGrade: avgGrade,
    technicalDifficulty: Math.min(5, Math.max(1, Math.round((avgGrade / 3) + 1.5))),
    difficulty,
    bikeSuitability: inferBikeSuitability(way.tags),
  };
}

async function fetchElevations(coordsLonLat) {
  const encoded = coordsLonLat.map(([lon, lat]) => `${lat},${lon}`).join('|');
  const url = `https://api.open-topo-data.org/v1/mapzen?locations=${encodeURIComponent(encoded)}`;
  console.info('[RideFlow] elevation request URL', url);
  const response = await fetch(url);
  if (!response.ok) {
    const body = await response.text();
    console.error('[RideFlow] elevation error', response.status, body.slice(0, 500));
    throw new Error(`Elevation HTTP ${response.status}`);
  }
  const json = await response.json();
  return (json.results || []).map((r) => r.elevation ?? 0);
}

async function getTrailPhotos(tags, lat, lon) {
  if (tags.image && /^https?:\/\//.test(tags.image)) return [tags.image];
  try {
    const geoUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=geosearch&ggscoord=${lat}%7C${lon}&ggsradius=6000&ggslimit=2&prop=pageimages&pithumbsize=900&format=json&origin=*`;
    const res = await fetch(geoUrl);
    const json = await res.json();
    const pages = Object.values(json.query?.pages || {});
    return pages.map((p) => p.thumbnail?.source).filter(Boolean);
  } catch {
    return [];
  }
}

function applyFiltersAndScores() {
  state.compatibilityScores = new Map();
  const scored = state.trails.map((trail) => {
    const score = compatibilityScore(trail);
    state.compatibilityScores.set(trail.id, score);
    return { ...trail, compatibility: score };
  });

  const steps = { initial: scored.length };
  let current = scored.filter((trail) => state.filters.difficulties.has(trail.difficulty.key));
  steps.afterDifficulty = current.length;
  current = current.filter((trail) => trail.distanceMiles <= state.filters.maxDistance);
  steps.afterDistance = current.length;
  current = current.filter((trail) => trail.elevationGainFeet <= state.filters.maxElevation);
  steps.afterElevation = current.length;

  current.sort((a, b) => b.compatibility - a.compatibility);
  state.filteredTrails = current;
  state.debug.filterSteps = steps;
  state.debug.afterFilteringCount = current.length;

  console.info('[RideFlow] filter elimination', steps);
  console.info('[RideFlow] trail count AFTER filtering', current.length);
}

function compatibilityScore(trail) {
  const rideTypeMatch = state.filters.rideType === 'flow' ? 1 - clamp(trail.averageGrade / 18, 0, 1) : clamp(trail.averageGrade / 18, 0, 1);
  const bikeTypeMatch = trail.bikeSuitability[state.filters.bikeType] ?? 0.5;
  const distanceFit = 1 - clamp(trail.distanceMiles / Math.max(state.filters.maxDistance, 1), 0, 1);
  const elevationFit = 1 - clamp(trail.elevationGainFeet / Math.max(state.filters.maxElevation, 1), 0, 1);
  const score = (0.5 * rideTypeMatch + 0.3 * bikeTypeMatch + 0.2 * ((distanceFit + elevationFit) / 2)) * 100;
  console.info('[RideFlow] compatibility computation', { trailId: trail.id, score: Math.round(score) });
  return Math.round(clamp(score, 0, 100));
}

function renderLoadingSkeletons() {
  els.trailGrid.innerHTML = '<div class="skeleton"></div>'.repeat(6);
}

function renderGrid() {
  if (state.loading) return;
  if (state.error) {
    els.trailGrid.innerHTML = '<p>API error. Use Retry and inspect debug panel.</p>';
    return;
  }
  if (state.filteredTrails.length === 0) {
    els.trailGrid.innerHTML = '<p>No trails match current filters.</p>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const trail of state.filteredTrails) {
    const card = document.createElement('button');
    card.className = 'card';
    card.dataset.id = String(trail.id);
    card.style.boxShadow = `0 0 ${Math.max(10, trail.compatibility / 3)}px rgba(57,255,20,.45)`;
    const diff = difficultyColor(trail.difficulty.key);
    card.innerHTML = `
      ${trail.photos[0] ? `<img loading="lazy" class="card-image" src="${trail.photos[0]}" alt="${trail.name}"/>` : '<div class="card-image placeholder">No Photo</div>'}
      <div class="card-body">
        <div class="card-title">${trail.name}</div>
        <div class="meta"><span class="badge" style="background:${diff.bg};color:${diff.text}">${trail.difficulty.label}</span><span class="compat" style="background:linear-gradient(120deg,#2ca71f,#84ff5b)">${trail.compatibility}%</span></div>
        <div class="meta"><span>${trail.distanceMiles.toFixed(1)} mi</span><span>${Math.round(trail.elevationGainFeet)} ft</span></div>
      </div>`;
    card.onclick = () => openTrailDetail(trail.id);
    frag.append(card);
  }
  els.trailGrid.replaceChildren(frag);
}

function renderMap() {
  for (const layer of trailPolylines.values()) layer.remove();
  for (const marker of trailheadMarkers.values()) marker.remove();
  trailPolylines.clear();
  trailheadMarkers.clear();
  clearHeatmap();

  for (const trail of state.filteredTrails) {
    const latlngs = trail.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
    const line = L.polyline(latlngs, { color: difficultyColor(trail.difficulty.key).line, weight: 4, opacity: 0.8 }).addTo(map);
    const marker = L.circleMarker([trail.trailhead.lat, trail.trailhead.lng], { radius: 5, color: '#9cf98a', fillColor: '#39ff14', fillOpacity: 0.9, weight: 1 }).addTo(map);
    line.on('click', () => openTrailDetail(trail.id));
    marker.on('click', () => openTrailDetail(trail.id));
    trailPolylines.set(trail.id, line);
    trailheadMarkers.set(trail.id, marker);
  }
  console.info('[RideFlow] map render confirmation', { rendered: state.filteredTrails.length });
}

function openTrailDetail(trailId) {
  const trail = state.filteredTrails.find((t) => t.id === trailId) || state.trails.find((t) => t.id === trailId);
  if (!trail) return;
  state.selectedTrail = trail;
  const mapsLink = `https://www.google.com/maps/search/?api=1&query=${trail.trailhead.lat},${trail.trailhead.lng}`;
  const mins = Math.round((trail.distanceMiles / 7 + trail.elevationGainFeet / 2000) * 60);

  els.detailContent.innerHTML = `
    ${trail.photos[0] ? `<img class="hero" src="${trail.photos[0]}" alt="${trail.name}"/>` : '<div class="hero"></div>'}
    <div class="detail-body">
      <h2>${trail.name}</h2>
      <div class="meta"><span class="badge" style="background:${difficultyColor(trail.difficulty.key).bg};color:${difficultyColor(trail.difficulty.key).text}">${trail.difficulty.label}</span><span>${trail.compatibility}% compatible</span></div>
      <p class="meta"><span>${trail.distanceMiles.toFixed(1)} mi</span><span>${Math.round(trail.elevationGainFeet)} ft gain</span></p>
      <p class="meta"><span>${mins} min est.</span><span>Avg grade ${trail.averageGrade.toFixed(1)}%</span><span>Technical ${trail.technicalDifficulty}/5</span></p>
      <canvas id="elevChart" width="420" height="120"></canvas>
      <button id="startRouteBtn" class="primary-btn" type="button">Start Route</button>
      <a class="secondary-btn" target="_blank" rel="noreferrer" href="${mapsLink}">Open in Google Maps</a>
    </div>`;

  drawElevationChart(trail.elevations);
  renderHeatmapForTrail(trail);
  switchView('detail');

  document.getElementById('startRouteBtn').onclick = () => {
    switchView('map');
    if (routePulseLayer) routePulseLayer.remove();
    routePulseLayer = L.circle([trail.trailhead.lat, trail.trailhead.lng], { radius: 40, color: '#39ff14', fillOpacity: 0.2, weight: 1 }).addTo(map);
    map.flyTo([trail.trailhead.lat, trail.trailhead.lng], 14, { duration: 0.8 });
  };
}

function drawElevationChart(values) {
  const canvas = document.getElementById('elevChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const min = Math.min(...values);
  const max = Math.max(...values);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.beginPath();
  values.forEach((v, i) => {
    const x = (i / Math.max(values.length - 1, 1)) * canvas.width;
    const y = canvas.height - ((v - min) / (max - min || 1)) * (canvas.height - 12) - 6;
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#39ff14';
  ctx.lineWidth = 3;
  ctx.stroke();
}

function renderHeatmapForTrail(trail) {
  clearHeatmap();
  trailPolylines.forEach((line, id) => line.setStyle({ opacity: id === trail.id ? 0.18 : 0.1 }));
  const latlngs = trail.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
  if (!trail.segmentGrades?.length) {
    console.warn('[RideFlow] missing segment grades for heatmap', trail.id);
    return;
  }
  trail.segmentGrades.forEach((grade, i) => {
    const seg = [latlngs[i], latlngs[i + 1]];
    if (!seg[0] || !seg[1]) return;
    selectedHeatmap.push(L.polyline(seg, { color: gradeToColor(grade), weight: 7, opacity: 0.96 }).addTo(map));
  });
}

function clearHeatmap() {
  selectedHeatmap.forEach((layer) => layer.remove());
  selectedHeatmap = [];
  trailPolylines.forEach((line) => line.setStyle({ opacity: 0.8 }));
}

function renderDebugPanel(show) {
  if (!show) {
    els.debugPanel.classList.add('hidden');
    els.debugPanel.innerHTML = '';
    return;
  }
  els.debugPanel.classList.remove('hidden');
  els.debugPanel.innerHTML = `<h4>Data Diagnostics</h4>
API endpoint: ${state.debug.requestUrl}
Status code: ${state.debug.statusCode ?? 'n/a'}
Response length: ${state.debug.responseLength}
Parsed count before filtering: ${state.debug.parsedCountBeforeFiltering}
Count after filtering: ${state.debug.afterFilteringCount}
Filter step counts: ${JSON.stringify(state.debug.filterSteps)}
Active filters: ${JSON.stringify({ ...state.filters, difficulties: [...state.filters.difficulties] })}
Map bounds: ${state.debug.mapBounds}
API key present: ${state.debug.apiKeyPresent}
Raw response (truncated): ${state.debug.rawResponse}`;
}

function setStatus(message, type = 'info', showRetry = false) {
  els.statusText.textContent = message;
  els.statusBanner.className = `status-banner ${type}`;
  els.statusBanner.classList.remove('hidden');
  els.statusRetryBtn.classList.toggle('hidden', !showRetry);
}

function fallbackBoundsFromCenter(lat, lon, radiusKm) {
  const degLat = radiusKm / 111;
  const degLon = radiusKm / (111 * Math.cos((lat * Math.PI) / 180));
  return L.latLngBounds([lat - degLat, lon - degLon], [lat + degLat, lon + degLon]);
}

function isValidBounds(bounds) {
  if (!bounds) return false;
  const n = bounds.getNorth();
  const s = bounds.getSouth();
  const e = bounds.getEast();
  const w = bounds.getWest();
  return Math.abs(n - s) > 0.001 && Math.abs(e - w) > 0.001;
}

function sampleCoordinates(coords, max = 24) {
  if (coords.length <= max) return coords;
  const jump = Math.ceil(coords.length / max);
  const out = [];
  for (let i = 0; i < coords.length; i += jump) out.push(coords[i]);
  if (out[out.length - 1] !== coords[coords.length - 1]) out.push(coords[coords.length - 1]);
  return out;
}

function computeSegmentGrades(coords, elevations) {
  const grades = [];
  for (let i = 0; i < Math.min(coords.length, elevations.length) - 1; i++) {
    const runMiles = computeDistanceMiles([coords[i], coords[i + 1]]);
    const riseFeet = (elevations[i + 1] - elevations[i]) * 3.28084;
    grades.push(Math.abs((riseFeet / Math.max(runMiles * 5280, 1)) * 100));
  }
  return grades;
}

function computeDistanceMiles(coords) {
  let total = 0;
  for (let i = 1; i < coords.length; i++) total += haversineMiles(coords[i - 1], coords[i]);
  return total;
}

function haversineMiles([lon1, lat1], [lon2, lat2]) {
  const r = 3958.8;
  const rad = (v) => (v * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeElevationGainFeet(elevations) {
  let gain = 0;
  for (let i = 1; i < elevations.length; i++) if (elevations[i] > elevations[i - 1]) gain += elevations[i] - elevations[i - 1];
  return gain * 3.28084;
}

function mapDifficulty(mtbScale, sacScale, gain, distance) {
  const value = Number(mtbScale || 0);
  if (value >= 4 || sacScale?.includes('demanding')) return { key: 'expert', label: 'Expert' };
  if (value >= 2 || gain / Math.max(distance, 1) > 370) return { key: 'advanced', label: 'Advanced' };
  if (value >= 1 || gain / Math.max(distance, 1) > 170) return { key: 'moderate', label: 'Moderate' };
  return { key: 'easy', label: 'Easy' };
}

function inferBikeSuitability(tags) {
  const raw = `${tags.surface || ''} ${tags.smoothness || ''}`.toLowerCase();
  return {
    hardtail: raw.includes('rock') ? 0.55 : 0.9,
    full_suspension: raw.includes('rock') ? 1 : 0.85,
    downhill: tags['mtb:scale'] && Number(tags['mtb:scale']) >= 3 ? 0.95 : 0.45,
  };
}

function difficultyColor(key) {
  return {
    easy: { bg: '#34c759', text: '#021109', line: '#58e272' },
    moderate: { bg: '#3388ff', text: '#fff', line: '#64a9ff' },
    advanced: { bg: '#ff7f11', text: '#120500', line: '#ff9f45' },
    expert: { bg: '#ff3a3a', text: '#fff', line: '#ff5f5f' },
  }[key];
}

function gradeToColor(grade) {
  if (grade < 4) return '#39ff14';
  if (grade < 8) return '#ffe74a';
  if (grade < 12) return '#ff9d2e';
  return '#ff3f3f';
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
