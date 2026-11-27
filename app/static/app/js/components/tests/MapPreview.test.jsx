// Must come first: lets Leaflet use its SVG renderer under jsdom (see the file)
import './leafletSvgMock';
import React from 'react';
import { mount } from 'enzyme';
import L from 'leaflet';
import MapPreview from '../MapPreview';

// a map that actually has a size, so fitBounds() has something to fit into
Object.defineProperty(window.HTMLElement.prototype, "clientWidth", {configurable: true, get: () => 800});
Object.defineProperty(window.HTMLElement.prototype, "clientHeight", {configurable: true, get: () => 400});
// View changes land at once instead of on animation frames/timers: an animation would
// outlive the test that started it and blow up against a map that is already gone.
L.Map.mergeOptions({zoomAnimation: false});
L.PosAnimation.prototype.run = function (el, newPos, duration, easeLinearity) {
  // set up exactly like Leaflet does, then do right away what its stop() does
  this.stop();
  this._el = el;
  this._inProgress = true;
  this._duration = duration || 0.25;
  this._easeOutPower = 1 / Math.max(easeLinearity || 0.5, 0.2);
  this._startPos = L.DomUtil.getPosition(el);
  this._offset = newPos.subtract(this._startPos);
  this._startTime = +new Date();
  this.fire("start");
  this._step(true);
  this._complete();
};

// Photos that are not Blobs are read through parseExif(); every read is counted.
// parseIn > 0 makes the read slow, to exercise loads that overlap in time.
// pitch (optional) simulates the DJI gimbal pitch from XMP (-90 = straight down).
const photo = (name, lat, lng, ts, parseIn = 0, pitch) => {
  const p = {name, type: "image/jpeg", size: 1000, parses: 0};
  p.parseExif = () => {
    p.parses++;
    return new Promise(resolve => setTimeout(() => {
      const exif = {latitude: lat, longitude: lng, DateTimeOriginal: new Date(ts)};
      if (pitch !== undefined) exif.GimbalPitchDegree = pitch;
      resolve(exif);
    }, parseIn));
  };
  return p;
};
const flush = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

// A ~334 m (0.003 deg lat) x ~386 m (0.004 deg lng) frame around the photos
const FRAME = [[29.9995, 109.9985], [29.9995, 110.0025], [30.0025, 110.0025], [30.0025, 109.9985]];

// something drawn by React inside the Leaflet container (enzyme's tree does not show it)
const inMap = (mp, selector) => !!mp.container.querySelector(selector);

const mounted = [];
const mountPreview = props => {
  const wrapper = mount(<MapPreview {...props} />);
  mounted.push(wrapper);
  return wrapper;
};

afterEach(() => {
  while (mounted.length) mounted.pop().unmount();
});

describe('<MapPreview />', () => {
  it('renders without exploding', () => {
    const wrapper = mountPreview({getFiles: () => []});
    expect(wrapper.exists()).toBe(true);
  });

  it('plots one marker per photo and reads each photo only once', async () => {
    // 回归：剔除照片后宿主拿「全部剩余文件」重画地图，旧实现把这些文件又解析并追加了一遍
    const a = photo("a.jpg", 30.000, 110.000, 1000),
          b = photo("b.jpg", 30.001, 110.001, 2000),
          c = photo("c.jpg", 30.002, 110.002, 3000);
    let files = [a, b, c];
    const wrapper = mountPreview({getFiles: () => files});
    await flush();
    const mp = wrapper.instance();
    expect(mp.fileToLayer.size).toBe(3);

    files = [a, c];                                     // b taken out of the upload
    wrapper.setProps({getFiles: () => files});
    await flush();
    expect(mp.fileToLayer.size).toBe(2);
    expect(mp.exifData.map(e => e.image.name)).toEqual(["a.jpg", "c.jpg"]);

    files = [a, c, photo("d.jpg", 30.003, 110.003, 4000)];   // a second folder is imported
    wrapper.setProps({getFiles: () => files});
    await flush();
    expect(mp.fileToLayer.size).toBe(3);
    expect([a.parses, c.parses]).toEqual([1, 1]);       // never read from disk again
  });

  it('leaves a single set of markers behind when loads overlap', async () => {
    // 回归：第一批还没解析完又加了第二批，旧实现会在地图上留下第二组图层，
    // 之后剔除的照片在这组里删不掉，成了「还在但选不中」的残影
    const slow = photo("slow.jpg", 30.000, 110.000, 1000, 30);
    let files = [slow];
    const wrapper = mountPreview({getFiles: () => files});

    files = [slow, photo("fast.jpg", 30.001, 110.001, 2000)];
    wrapper.setProps({getFiles: () => files});          // while slow.jpg is still being parsed
    await flush(80);

    const mp = wrapper.instance();
    expect(mp.fileToLayer.size).toBe(2);

    const groups = [];
    mp.map.eachLayer(layer => { if (layer instanceof L.FeatureGroup) groups.push(layer); });
    expect(groups).toHaveLength(1);

    files = [files[1]];                                 // now remove slow.jpg
    wrapper.setProps({getFiles: () => files});
    await flush();
    const markers = [];
    mp.map.eachLayer(layer => { if (layer instanceof L.CircleMarker) markers.push(layer); });
    expect(markers).toHaveLength(1);                    // nothing lingers on the map
  });

  it('offers the tools only when the host supports them', async () => {
    const buttons = mp => mp.map.getContainer().querySelectorAll(".map-tools a").length;

    const bare = mountPreview({getFiles: () => []}).instance();
    expect(buttons(bare)).toBe(0);

    const remove = mountPreview({getFiles: () => [], onRemoveFiles: () => {}}).instance();
    expect(buttons(remove)).toBe(2);    // 剔除 + 只留正射（去倾斜）

    const split = mountPreview({getFiles: () => [], projectId: 7, getTaskInfo: () => ({})}).instance();
    expect(buttons(split)).toBe(1);
  });

  it('「只留正射」：对话框里改阈值实时刷新统计，确认后精确移除', async () => {
    const nadir = photo("nadir.jpg", 30.000, 110.000, 1000, 0, -90),
          tilt60 = photo("tilt60.jpg", 30.001, 110.001, 2000, 0, -60),
          tilt45 = photo("tilt45.jpg", 30.002, 110.002, 3000, 0, -45),
          noXmp = photo("noxmp.jpg", 30.003, 110.003, 4000);
    const removed = [];
    const wrapper = mountPreview({getFiles: () => [nadir, tilt60, tilt45, noXmp],
      onRemoveFiles: files => removed.push(files)});
    await flush();
    const mp = wrapper.instance();

    mp.removeTiltedButton();                        // 打开对话框（有倾角数据）
    const dlg = mp.tiltDialog;
    expect(dlg.formDialog.state.showModal).toBe(true);

    // 默认阈值 15：统计实时显示 -60/-45 将被移除
    expect(wrapper.text()).toContain("将移除 2 张");
    expect(wrapper.text()).toContain("保留 2 张");
    expect(wrapper.text()).toContain("无倾角数据 1 张");
    expect(dlg.formDialog.props.saveLabel).toBe("去除 2 张");

    // 阈值收紧到 40°：统计和按钮文字跟着变
    dlg.setState({threshold: 40});
    expect(wrapper.text()).toContain("将移除 1 张");
    expect(dlg.formDialog.props.saveLabel).toBe("去除 1 张");

    // 提交：只移除 -45（tilt 45 > 40）
    dlg.formDialog.handleSave({preventDefault() {}});
    for (let i = 0; i < 100 && dlg.formDialog.state.showModal; i++){
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(removed).toEqual([[tilt45]]);
    expect(dlg.formDialog.state.showModal).toBe(false);
  });

  it('「只留正射」：阈值下没有照片时提交在对话框里报错，不碰队列', async () => {
    const nadir = photo("nadir.jpg", 30.000, 110.000, 1000, 0, -90);
    const removed = [];
    const wrapper = mountPreview({getFiles: () => [nadir], onRemoveFiles: files => removed.push(files)});
    await flush();
    const mp = wrapper.instance();

    mp.removeTiltedButton();
    const dlg = mp.tiltDialog;
    expect(dlg.formDialog.state.showModal).toBe(true);
    expect(wrapper.text()).toContain("将移除 0 张");

    dlg.formDialog.handleSave({preventDefault() {}});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(dlg.formDialog.state.showModal).toBe(true);      // 报错留在对话框里
    expect(dlg.formDialog.state.error).toContain("没有倾角大于 15°");
    expect(removed).toEqual([]);
  });

  it('「只留正射」：照片没有云台倾角数据时按钮只提示，不出对话框', async () => {
    const a = photo("a.jpg", 30.000, 110.000, 1000);
    const removed = [];
    const wrapper = mountPreview({getFiles: () => [a], onRemoveFiles: files => removed.push(files)});
    await flush();

    const savedNotice = wrapper.instance().showNotice;
    const notices = [];
    wrapper.instance().showNotice = msg => notices.push(msg);
    wrapper.instance().removeTiltedButton();
    wrapper.instance().showNotice = savedNotice;

    expect(removed).toEqual([]);
    expect(notices[notices.length - 1]).toContain("云台倾角");
    expect(wrapper.instance().tiltDialog.formDialog.state.showModal).toBe(false);
  });

  it('范围改名走对话框而不是原生 prompt', async () => {
    const wrapper = mountPreview({getFiles: () => [], projectId: 7, getTaskInfo: () => ({})});
    await flush();
    const mp = wrapper.instance();
    const poly = {id: 1, name: "范围 1", latlngs: FRAME};

    mp.renameDialog.show(poly);
    expect(mp.renameDialog.formDialog.state.showModal).toBe(true);
    expect(mp.renameDialog.state.name).toBe("范围 1");

    mp.renameDialog.setState({name: "  东测区  "});
    mp.renameDialog.formDialog.handleSave({preventDefault() {}});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(poly.name).toBe("东测区");                       // 首尾空白裁掉
    expect(mp.renameDialog.formDialog.state.showModal).toBe(false);

    // 空名字报错留在对话框里
    mp.renameDialog.show(poly);
    mp.renameDialog.setState({name: "   "});
    mp.renameDialog.formDialog.handleSave({preventDefault() {}});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(poly.name).toBe("东测区");
    expect(mp.renameDialog.formDialog.state.error).toContain("不能为空");
  });

  it('marks selected photos in red and hands them to the host for removal', async () => {
    const a = photo("a.jpg", 30.000, 110.000, 1000),
          b = photo("b.jpg", 30.001, 110.001, 2000);
    const removed = [];
    const wrapper = mountPreview({getFiles: () => [a, b], onRemoveFiles: files => removed.push(files)});
    await flush();
    const mp = wrapper.instance();

    mp.enterSelectMode();
    expect(mp.state.selectMode).toBe(true);
    expect(inMap(mp, ".map-select-bar")).toBe(true);
    expect(inMap(mp, ".map-select-box")).toBe(true);

    mp.toggleSelection([a, b]);
    expect(mp.state.selectedCount).toBe(2);
    expect(mp.fileToLayer.get(a).options.fillColor).toBe("#e74c3c");

    mp.toggleSelection([a]);                            // selecting a selected photo again deselects it
    expect(mp.state.selectedCount).toBe(1);
    expect(mp.fileToLayer.get(a).options.fillColor).toBe("#4b96f3");

    mp.removeSelected();
    expect(removed).toEqual([[b]]);
    expect(mp.state.selectedCount).toBe(0);

    mp.exitSelectMode();
    expect(inMap(mp, ".map-select-bar")).toBe(false);
    expect(inMap(mp, ".map-select-box")).toBe(false);
    expect(mp.map.dragging.enabled()).toBe(true);
  });

  it('counts the photos of each frame for the split preview', async () => {
    const inside = photo("inside.jpg", 30.001, 110.001, 1000),
          outside = photo("outside.jpg", 30.010, 110.010, 2000);
    const wrapper = mountPreview({getFiles: () => [inside, outside], projectId: 7, getTaskInfo: () => ({})});
    await flush();
    const mp = wrapper.instance();
    mp.splitPolys = [{id: 1, name: "范围 1", latlngs: FRAME, layer: null}];

    const plan = mp.buildSplitPlan(0);
    expect(plan.items[0].files).toEqual([inside]);
    expect(plan.items[0].count).toBe(1);
    expect(plan.items[0].area).toBeCloseTo(0.1288, 3);
    expect(plan.total).toBe(2);
    expect(plan.shared).toBe(0);
    expect(plan.outside).toBe(1);
    expect(mp.splitLabel(mp.splitPolys[0])).toBe("范围 1 · 1 张");
  });

  it('keeps drawing frame after frame, and stops only when asked to', async () => {
    // 回归：画完一个范围时原生工具会自己退出，那次「退出」不是用户要停，拆分模式不该跟着结束
    const wrapper = mountPreview({getFiles: () => [], projectId: 7, getTaskInfo: () => ({})});
    await flush();
    const mp = wrapper.instance();
    const ll = (lat, lng) => L.latLng(lat, lng);

    mp.enterSplitMode();
    expect(mp.state.splitMode).toBe(true);
    expect(mp.cropButton.isCropping()).toBe(true);                 // the native tool is armed

    // first frame, closed on its first vertex (the tool records that closing vertex too)
    mp.onPolygonCreated(L.polygon([[29.999, 109.999], [29.999, 110.002], [30.002, 110.002], [30.002, 109.999], [29.999, 109.999]]));
    mp.cropButton.toggleCrop();                                     // ... and the tool exits by itself
    expect(mp.state.splitMode).toBe(true);                          // not a reason to leave split mode
    expect(mp.splitPolys).toHaveLength(1);
    expect(mp.splitPolys[0].latlngs).toHaveLength(4);               // closing vertex dropped
    await flush();
    expect(mp.cropButton.isCropping()).toBe(true);                  // ready for the next frame
    expect(mp.state.splitCount).toBe(1);
    expect(inMap(mp, ".map-split-bar")).toBe(true);

    // second frame
    mp.onPolygonCreated(L.polygon([ll(30.01, 110.01), ll(30.01, 110.02), ll(30.02, 110.02)]));
    mp.cropButton.toggleCrop();
    await flush();
    expect(mp.splitPolys.map(p => p.name)).toEqual(["范围 1", "范围 2"]);

    // the user presses the crop icon to stop drawing: now split mode ends
    mp.cropButton.toggleCrop();
    expect(mp.cropButton.isCropping()).toBe(false);
    expect(mp.state.splitMode).toBe(false);
    await flush();
    expect(mp.cropButton.isCropping()).toBe(false);                 // and it is not re-armed
    expect(mp.state.splitCount).toBe(2);                            // the frames drawn so far are kept
    // the bar stays as well: that is where "预览拆分" lives
    expect(inMap(mp, ".map-split-bar")).toBe(true);
    expect(mp.container.querySelector(".map-split-bar").textContent).toContain("继续画框");
  });

  it('hands the frames to the host as batches when the split is confirmed', async () => {
    const mp1 = {name: "范围 1", files: []};
    const mp2 = {name: "范围 2", files: []};
    const handedOver = [];
    const wrapper = mountPreview({getFiles: () => [], projectId: 7, getTaskInfo: () => ({}),
      onNewTasks: batches => handedOver.push(batches)});
    await flush();
    const mp = wrapper.instance();
    mp.splitPolys = [
      {id: 1, name: "范围 1", latlngs: FRAME, layer: null},
      {id: 2, name: "范围 2", latlngs: FRAME, layer: null}
    ];
    mp.setState({splitMode: true, splitCount: 2});
    mp.splitGroup = {removeLayer: () => {}};

    mp.handleSplitDone([mp1, mp2]);

    // 拆分不再建任务：范围原样交给宿主（宿主把它们变回「刚导入」的批次），地图清空范围
    expect(handedOver).toEqual([[mp1, mp2]]);
    expect(mp.splitPolys).toEqual([]);
    expect(mp.state.splitMode).toBe(false);
  });

  it('leaves select mode when split mode starts, and the other way round', async () => {
    const mp = mountPreview({getFiles: () => [], projectId: 7, getTaskInfo: () => ({})}).instance();
    await flush();

    mp.enterSelectMode();
    mp.enterSplitMode();
    expect(mp.state.selectMode).toBe(false);
    expect(mp.state.splitMode).toBe(true);

    const a = photo("a.jpg", 30, 110, 1000);
    mp.toggleSelectMode();
    expect(mp.state.selectMode).toBe(true);
    expect(mp.state.splitMode).toBe(false);
    expect(mp.cropButton.isCropping()).toBe(false);
  });
});
