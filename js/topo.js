/**
 * Zero-dependency TopoJSON decoder for Natural Earth 110m vector coastlines & borders.
 * Handles antimeridian-crossing rings (e.g., Fiji, Chukotka) and Antarctica's south-polar wrap.
 */

function decodeArcs(topo) {
  const scale = topo.transform?.scale ?? [1, 1];
  const translate = topo.transform?.translate ?? [0, 0];
  const [sx, sy] = scale;
  const [tx, ty] = translate;

  return topo.arcs.map((arc) => {
    let x = 0;
    let y = 0;
    const pts = new Array(arc.length);
    for (let i = 0; i < arc.length; i++) {
      x += arc[i][0];
      y += arc[i][1];
      pts[i] = {
        lon: x * sx + tx,
        lat: y * sy + ty,
      };
    }
    return pts;
  });
}

function stitchRing(arcIndices, decodedArcs) {
  const raw = [];
  for (let i = 0; i < arcIndices.length; i++) {
    const ref = arcIndices[i];
    const reversed = ref < 0;
    const arc = decodedArcs[reversed ? ~ref : ref];
    if (!arc || arc.length === 0) continue;

    if (reversed) {
      for (let j = arc.length - 1; j >= 0; j--) {
        const pt = arc[j];
        if (
          raw.length > 0 &&
          Math.abs(raw[raw.length - 1].lon - pt.lon) < 1e-9 &&
          Math.abs(raw[raw.length - 1].lat - pt.lat) < 1e-9
        ) {
          continue;
        }
        raw.push({ lon: pt.lon, lat: pt.lat });
      }
    } else {
      for (let j = 0; j < arc.length; j++) {
        const pt = arc[j];
        if (
          raw.length > 0 &&
          Math.abs(raw[raw.length - 1].lon - pt.lon) < 1e-9 &&
          Math.abs(raw[raw.length - 1].lat - pt.lat) < 1e-9
        ) {
          continue;
        }
        raw.push({ lon: pt.lon, lat: pt.lat });
      }
    }
  }
  return raw;
}

function unwrapRing(rawPoints) {
  if (rawPoints.length === 0) {
    return {
      points: [],
      unwrappedPoints: [],
      minLon: 0,
      maxLon: 0,
      minLat: 0,
      maxLat: 0,
      wrapsAntimeridian: false,
      isPolarSouth: false,
    };
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minRawLon = Infinity;
  let maxRawLon = -Infinity;
  let hasJump = false;

  for (let i = 0; i < rawPoints.length; i++) {
    const p = rawPoints[i];
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minRawLon) minRawLon = p.lon;
    if (p.lon > maxRawLon) maxRawLon = p.lon;
    if (i > 0 && Math.abs(p.lon - rawPoints[i - 1].lon) > 180) {
      hasJump = true;
    }
  }

  // Detect Antarctica main continental shelf ring (crosses ±180° at high southern latitude)
  const isPolarSouth = hasJump && minLat < -80 && maxRawLon - minRawLon > 300;
  if (isPolarSouth) {
    return {
      points: rawPoints,
      unwrappedPoints: rawPoints,
      minLon: -180,
      maxLon: 180,
      minLat,
      maxLat,
      wrapsAntimeridian: true,
      isPolarSouth: true,
    };
  }

  const unwrapped = new Array(rawPoints.length);
  let shift = 0;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (let i = 0; i < rawPoints.length; i++) {
    const rawLon = rawPoints[i].lon;
    if (i > 0) {
      const prevLon = unwrapped[i - 1].lon;
      let candidate = rawLon + shift;
      while (candidate - prevLon > 180) {
        shift -= 360;
        candidate = rawLon + shift;
      }
      while (candidate - prevLon < -180) {
        shift += 360;
        candidate = rawLon + shift;
      }
    }
    const lon = rawLon + shift;
    const lat = rawPoints[i].lat;
    unwrapped[i] = { lon, lat };
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  return {
    points: rawPoints,
    unwrappedPoints: unwrapped,
    minLon,
    maxLon,
    minLat,
    maxLat,
    wrapsAntimeridian: hasJump,
    isPolarSouth: false,
  };
}

function extractRingsFromGeometry(geom, decodedArcs, outRings) {
  if (!geom) return;
  if (geom.type === 'Polygon') {
    for (let i = 0; i < geom.arcs.length; i++) {
      const ring = unwrapRing(stitchRing(geom.arcs[i], decodedArcs));
      if (ring.points.length >= 3) {
        outRings.push({
          ...ring,
          isHole: i > 0,
          properties: geom.properties || null,
        });
      }
    }
  } else if (geom.type === 'MultiPolygon') {
    for (let p = 0; p < geom.arcs.length; p++) {
      const poly = geom.arcs[p];
      for (let i = 0; i < poly.length; i++) {
        const ring = unwrapRing(stitchRing(poly[i], decodedArcs));
        if (ring.points.length >= 3) {
          outRings.push({
            ...ring,
            isHole: i > 0,
            properties: geom.properties || null,
          });
        }
      }
    }
  } else if (geom.type === 'GeometryCollection') {
    for (const child of geom.geometries || []) {
      extractRingsFromGeometry(child, decodedArcs, outRings);
    }
  }
}

export function decodeWorldTopology(topo) {
  if (!topo || topo.type !== 'Topology' || !Array.isArray(topo.arcs)) {
    throw new Error('Invalid TopoJSON world atlas payload.');
  }

  const decodedArcs = decodeArcs(topo);
  const landRings = [];
  const countryRings = [];

  if (topo.objects?.land) {
    extractRingsFromGeometry(topo.objects.land, decodedArcs, landRings);
  }
  if (topo.objects?.countries) {
    extractRingsFromGeometry(topo.objects.countries, decodedArcs, countryRings);
  }

  return {
    landRings,
    countryRings,
  };
}
