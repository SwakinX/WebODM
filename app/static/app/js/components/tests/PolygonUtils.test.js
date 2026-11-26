import { pointInPolygon, inPolygonBuffered, polygonAreaKm2, polygonCenter, polygonToGeoJSON } from '../../classes/PolygonUtils';

// A ~223 m x ~193 m square just north of lat 30 (1e-3 deg of longitude is ~96 m there)
const SQ = [[30.000, 110.000], [30.000, 110.002], [30.002, 110.002], [30.002, 110.000]];

describe('PolygonUtils', () => {
  describe('pointInPolygon', () => {
    it('tells inside from outside, the edge counts as inside', () => {
      expect(pointInPolygon(30.001, 110.001, SQ)).toBe(true);
      expect(pointInPolygon(30.0005, 110.0015, SQ)).toBe(true);
      expect(pointInPolygon(29.999, 110.001, SQ)).toBe(false);
      expect(pointInPolygon(30.001, 110.003, SQ)).toBe(false);
      expect(pointInPolygon(30.000, 110.000, SQ)).toBe(true);
    });

    it('works for a non-axis-aligned polygon', () => {
      const tri = [[30.000, 110.000], [30.002, 110.000], [30.000, 110.002]];
      expect(pointInPolygon(30.0004, 110.0004, tri)).toBe(true);
      expect(pointInPolygon(30.0015, 110.0015, tri)).toBe(false);
    });
  });

  describe('inPolygonBuffered', () => {
    // ~19 m west of the square
    const justOutside = [30.001, 109.9998];

    it('with no buffer is the plain inside test', () => {
      expect(inPolygonBuffered(30.001, 110.001, SQ)).toBe(true);
      expect(inPolygonBuffered(justOutside[0], justOutside[1], SQ)).toBe(false);
    });

    it('pulls in photos that are close to the frame, since GPS is the camera not the footprint', () => {
      expect(inPolygonBuffered(justOutside[0], justOutside[1], SQ, 50)).toBe(true);
      expect(inPolygonBuffered(justOutside[0], justOutside[1], SQ, 10)).toBe(false);
      expect(inPolygonBuffered(30.001, 109.99, SQ, 50)).toBe(false);              // ~960 m away
    });

    it('gives the same answer when called repeatedly on the same polygon', () => {
      // 投影结果按多边形缓存，缓存不能让答案串掉
      const other = [[31.000, 111.000], [31.000, 111.002], [31.002, 111.002], [31.002, 111.000]];
      inPolygonBuffered(31.001, 111.001, other, 50);
      expect(inPolygonBuffered(30.001, 110.001, SQ)).toBe(true);
      expect(inPolygonBuffered(31.001, 111.001, SQ)).toBe(false);
    });
  });

  it('measures the area of a frame', () => {
    expect(polygonAreaKm2(SQ)).toBeCloseTo(0.0429, 4);
  });

  it('finds the centre of a frame', () => {
    const [lat, lng] = polygonCenter(SQ);
    expect(lat).toBeCloseTo(30.001, 6);
    expect(lng).toBeCloseTo(110.001, 6);
  });

  it('converts a frame to the boundary GeoJSON a task expects', () => {
    const geo = polygonToGeoJSON(SQ);
    expect(geo.type).toBe("Feature");
    expect(geo.geometry.type).toBe("Polygon");
    expect(geo.geometry.coordinates).toHaveLength(1);

    const ring = geo.geometry.coordinates[0];
    expect(ring).toHaveLength(5);                          // closed
    expect(ring[0]).toEqual([110.000, 30.000]);            // [lng, lat]
    expect(ring[4]).toEqual(ring[0]);
    expect(() => JSON.parse(JSON.stringify(geo))).not.toThrow();
  });
});
