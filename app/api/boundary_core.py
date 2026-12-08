# -*- coding: utf-8 -*-
"""Concave boundary generation from photo GPS positions.

Given a set of lon/lat points (typically EXIF GPS of the photos about to be
uploaded), compute a concave hull that hugs the outermost camera positions,
optionally buffered by a fixed distance in metres.

The alpha threshold is chosen automatically: the smallest value that connects
the point cloud into a single ring, so it adapts to any camera/GSD/spacing
without a per-project constant.
"""

import math

import numpy as np
from scipy.spatial import Delaunay, cKDTree
from pyproj import Transformer
from osgeo import ogr

MAX_POINTS = 20000
DEFAULT_BUFFER_M = 2.0
ALPHA_FACTORS = (1.5, 1.7, 1.9, 2.1, 2.3, 2.5, 2.8, 3.0, 3.3, 3.6, 4.0)


def _utm_epsg(lon, lat):
    zone = int(math.floor((lon + 180.0) / 6.0)) + 1
    return (32600 if lat >= 0 else 32700) + zone


def _filter_outliers(pts):
    """Drop points whose nearest neighbour is far outside the typical spacing."""
    if len(pts) < 10:
        return pts
    tree = cKDTree(pts)
    dist, _ = tree.query(pts, k=2)
    nn = dist[:, 1]
    med = float(np.median(nn))
    if med <= 0:
        return pts
    limit = med * 3.0
    keep = nn <= limit
    if keep.sum() < len(pts) * 0.9:
        # Too aggressive: fall back to a looser cutoff rather than deleting the dataset.
        limit = float(np.percentile(nn, 99))
        keep = nn <= limit
    return pts[keep]


def _boundary_edges(tri, pts, alpha):
    keep = []
    for s in tri.simplices:
        a, b, c = pts[s[0]], pts[s[1]], pts[s[2]]
        longest = max(math.hypot(*(a - b)), math.hypot(*(b - c)), math.hypot(*(c - a)))
        if longest <= alpha:
            keep.append(s)

    counts = {}
    for s in keep:
        for i, j in ((s[0], s[1]), (s[1], s[2]), (s[2], s[0])):
            key = (i, j) if i < j else (j, i)
            counts[key] = counts.get(key, 0) + 1
    return [e for e, c in counts.items() if c == 1]


def _rings_from_edges(edges):
    adj = {}
    for i, j in edges:
        adj.setdefault(i, []).append(j)
        adj.setdefault(j, []).append(i)

    used = set()
    rings = []
    for a, b in edges:
        key = (a, b) if a < b else (b, a)
        if key in used:
            continue
        used.add(key)
        ring = [a, b]
        prev, cur = a, b
        while True:
            nxt = None
            for nb in adj.get(cur, ()):
                k2 = (cur, nb) if cur < nb else (nb, cur)
                if k2 not in used:
                    nxt = nb
                    used.add(k2)
                    break
            if nxt is None:
                break
            ring.append(nxt)
            prev, cur = cur, nxt
            if cur == a:
                break
        if len(ring) >= 4:
            rings.append(ring)
    return rings


def _ring_area(ring, pts):
    s = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = pts[ring[i]]
        x2, y2 = pts[ring[(i + 1) % n]]
        s += x1 * y2 - x2 * y1
    return abs(s) * 0.5


def compute_concave_boundary(points, buffer_m=DEFAULT_BUFFER_M, alpha_factor=None):
    """points: iterable of (lon, lat).

    Returns a dict with the polygon as [[lon, lat], ...], plus diagnostics.
    Raises ValueError when the input cannot produce a polygon.
    """
    pts = np.asarray([(float(x), float(y)) for x, y in points], dtype=float)
    if len(pts) < 3:
        raise ValueError("at least 3 points are required")
    if len(pts) > MAX_POINTS:
        raise ValueError("too many points (max %d)" % MAX_POINTS)

    lon0, lat0 = float(np.median(pts[:, 0])), float(np.median(pts[:, 1]))
    epsg = _utm_epsg(lon0, lat0)
    fwd = Transformer.from_crs("EPSG:4326", "EPSG:%d" % epsg, always_xy=True)
    inv = Transformer.from_crs("EPSG:%d" % epsg, "EPSG:4326", always_xy=True)

    xy = np.asarray([fwd.transform(lon, lat) for lon, lat in pts], dtype=float)
    xy = np.unique(np.round(xy, 2), axis=0)
    if len(xy) < 3:
        raise ValueError("not enough distinct points")

    xy = _filter_outliers(xy)
    if len(xy) < 3:
        raise ValueError("not enough points left after outlier filtering")

    tree = cKDTree(xy)
    dist, _ = tree.query(xy, k=2)
    spacing = float(np.median(dist[:, 1]))

    try:
        tri = Delaunay(xy)
    except Exception as e:
        raise ValueError("triangulation failed: %s" % e)

    factors = (alpha_factor,) if alpha_factor else ALPHA_FACTORS
    chosen = None
    for f in factors:
        alpha = spacing * float(f)
        rings = _rings_from_edges(_boundary_edges(tri, xy, alpha))
        if not rings:
            continue
        rings.sort(key=lambda r: _ring_area(r, xy), reverse=True)
        chosen = (alpha, float(f), rings)
        if len(rings) == 1:
            break

    if chosen is None:
        raise ValueError("could not derive a closed boundary from these points")

    alpha, factor, rings = chosen
    main = rings[0]
    ring_xy = [(float(xy[i][0]), float(xy[i][1])) for i in main]

    lr = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ring_xy:
        lr.AddPoint_2D(x, y)
    poly = ogr.Geometry(ogr.wkbPolygon)
    poly.AddGeometry(lr)

    area_raw = poly.GetArea()
    geom = poly.Buffer(buffer_m, 8) if buffer_m and buffer_m > 0 else poly
    geom = geom.SimplifyPreserveTopology(0.5)
    area_final = geom.GetArea()

    outer = geom.GetGeometryRef(0)
    if outer is None:
        raise ValueError("buffered polygon is empty")

    coords = []
    for i in range(outer.GetPointCount()):
        lon, lat = inv.transform(outer.GetX(i), outer.GetY(i))
        coords.append([round(lon, 8), round(lat, 8)])
    if coords[0] != coords[-1]:
        coords.append(coords[0])

    return {
        "coordinates": coords,
        "epsg": epsg,
        "alpha_m": round(alpha, 2),
        "alpha_factor": factor,
        "spacing_m": round(spacing, 2),
        "buffer_m": buffer_m,
        "points_in": int(len(pts)),
        "points_used": int(len(xy)),
        "rings": len(rings),
        "area_ha": round(area_final / 10000.0, 3),
        "area_before_buffer_ha": round(area_raw / 10000.0, 3),
    }
