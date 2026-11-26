// Planar geometry for the "split by frame" tool. Ranges are a few km across, so points
// are projected onto a local plane centred on the polygon's first vertex before
// distances and areas are measured in metres.
//
// A polygon is an array of [lat, lng] vertices; the closing vertex is not repeated.

const M_PER_DEG = 111320;
const projections = new WeakMap();    // polygon -> projected vertices

function project(pts){
    let proj = projections.get(pts);
    if (proj) return proj;

    const lat0 = pts[0][0], lng0 = pts[0][1];
    const kx = M_PER_DEG * Math.cos(lat0 * Math.PI / 180);
    proj = pts.map(p => [(p[1] - lng0) * kx, (p[0] - lat0) * M_PER_DEG]);
    projections.set(pts, proj);
    return proj;
}

export function pointInPolygon(lat, lng, pts){
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++){
        const yi = pts[i][0], xi = pts[i][1];
        const yj = pts[j][0], xj = pts[j][1];
        if (((yi > lat) !== (yj > lat)) &&
            (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
}

function segmentDistance(px, py, ax, ay, bx, by){
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx, cy = ay + t * dy;
    return Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
}

// Inside the polygon, or within `buffer` metres of its edge.
//
// Photo GPS is the camera position, not the footprint: a single shot covers roughly
// 50 m square, so photos right outside the frame are still needed along its edge.
export function inPolygonBuffered(lat, lng, pts, buffer = 0){
    if (pointInPolygon(lat, lng, pts)) return true;
    if (!buffer) return false;

    const lat0 = pts[0][0], lng0 = pts[0][1];
    const kx = M_PER_DEG * Math.cos(lat0 * Math.PI / 180);
    const px = (lng - lng0) * kx, py = (lat - lat0) * M_PER_DEG;
    const proj = project(pts);
    for (let i = 0, j = proj.length - 1; i < proj.length; j = i++){
        if (segmentDistance(px, py, proj[j][0], proj[j][1], proj[i][0], proj[i][1]) <= buffer) return true;
    }
    return false;
}

export function polygonAreaKm2(pts){
    const proj = project(pts);
    let area = 0;
    for (let i = 0, j = proj.length - 1; i < proj.length; j = i++){
        area += proj[j][0] * proj[i][1] - proj[i][0] * proj[j][1];
    }
    return Math.abs(area / 2) / 1e6;
}

export function polygonCenter(pts){
    let lat = 0, lng = 0;
    pts.forEach(p => { lat += p[0]; lng += p[1]; });
    return [lat / pts.length, lng / pts.length];
}

// The frame doubles as the task's boundary (its area of interest), in the axis order
// GeoJSON expects.
export function polygonToGeoJSON(pts){
    const ring = pts.map(p => [p[1], p[0]]);
    ring.push([pts[0][1], pts[0][0]]);
    return {
        type: "Feature",
        properties: {},
        geometry: {
            type: "Polygon",
            coordinates: [ring]
        }
    };
}
