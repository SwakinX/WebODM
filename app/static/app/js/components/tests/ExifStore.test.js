import ExifStore from '../../classes/ExifStore';

const photo = (name, type = "image/jpeg") => ({name, type});
const gps = (lat, lng, ts) => ({latitude: lat, longitude: lng, DateTimeOriginal: ts === null ? undefined : new Date(ts)});
const names = ({entries}) => entries.map(e => e.image.name);

describe('ExifStore', () => {
  it('asks to parse an image only until it has been read once', () => {
    const store = new ExifStore();
    const a = photo("a.jpg"), b = photo("b.jpg"), gcp = photo("geo.txt", "text/plain");

    expect(store.pending([a, b, gcp])).toEqual([a, b]);

    store.set(a, gps(1, 2, 1));
    store.set(b, null);                         // no GPS: read, but nothing to plot
    expect(store.pending([a, b, gcp])).toEqual([]);
  });

  it('lists each selected photo exactly once, so re-reading a file cannot double it', () => {
    // 回归：剔除照片后宿主会拿「全部剩余文件」重画地图，旧实现把它们又追加了一遍
    const store = new ExifStore();
    const a = photo("a.jpg"), b = photo("b.jpg"), c = photo("c.jpg");
    [a, b, c].forEach((f, i) => store.set(f, gps(10 + i, 20 + i, i)));

    expect(names(store.entries([a, b, c]))).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
    expect(names(store.entries([a, c]))).toEqual(["a.jpg", "c.jpg"]);           // b removed from the upload
    expect(names(store.entries([a, c, photo("d.jpg")]))).toEqual(["a.jpg", "c.jpg"]); // d was never parsed: not plotted
    expect(store.entries([a, b, c]).entries).toHaveLength(3);                    // back to the full list: still no duplicates
  });

  it('keeps photos without usable GPS out of the list', () => {
    const store = new ExifStore();
    const noGps = photo("no-gps.jpg"), partial = photo("partial.jpg"), ok = photo("ok.jpg");
    store.set(noGps, {});
    store.set(partial, {latitude: 1});                                           // longitude missing
    store.set(ok, gps(1, 2, 1));

    expect(names(store.entries([noGps, partial, ok]))).toEqual(["ok.jpg"]);
  });

  it('orders photos by capture time only when every one of them has a timestamp', () => {
    const store = new ExifStore();
    const a = photo("a.jpg"), b = photo("b.jpg"), c = photo("c.jpg");
    store.set(b, gps(1, 1, 200));
    store.set(a, gps(1, 1, 100));
    store.set(c, gps(1, 1, null));

    const timed = store.entries([b, a]);
    expect(timed.hasTimestamp).toBe(true);
    expect(names(timed)).toEqual(["a.jpg", "b.jpg"]);

    const untimed = store.entries([b, a, c]);
    expect(untimed.hasTimestamp).toBe(false);
    expect(names(untimed)).toEqual(["b.jpg", "a.jpg", "c.jpg"]);                 // selection order is kept
  });

  it('stores the altitude when the photo has one', () => {
    const store = new ExifStore();
    const a = photo("a.jpg");
    store.set(a, Object.assign(gps(1, 2, 1), {GPSAltitude: 123.4}));
    expect(store.entries([a]).entries[0].gps.altitude).toBe(123.4);
  });

  it('derives the tilt from the DJI gimbal pitch (-90 = straight down), or null without XMP', () => {
    const store = new ExifStore();
    const nadir = photo("nadir.jpg"), oblique = photo("oblique.jpg"), noXmp = photo("no-xmp.jpg");
    store.set(nadir, Object.assign(gps(1, 1, 1), {GimbalPitchDegree: -90}));      // 正下
    store.set(oblique, Object.assign(gps(2, 2, 2), {GimbalPitchDegree: -55}));    // 倾斜 35°
    store.set(noXmp, gps(3, 3, 3));                                               // 无 XMP

    const [eNadir, eOblique, eNoXmp] = store.entries([nadir, oblique, noXmp]).entries;
    expect(eNadir.tilt).toBe(0);
    expect(eOblique.tilt).toBe(35);
    expect(eNoXmp.tilt).toBe(null);
  });
});
