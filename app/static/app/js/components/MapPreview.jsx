import React from 'react';
import '../css/MapPreview.scss';
import 'leaflet/dist/leaflet.css';
import Leaflet from 'leaflet';
import PropTypes from 'prop-types';
import $ from 'jquery';
import ErrorMessage from './ErrorMessage';
import Standby from './Standby';
import Utils from '../classes/Utils';
import exifr from '../vendor/exifr';
import '../vendor/leaflet/leaflet-markers-canvas';
import { _, interpolate } from '../classes/gettext';
import CropButton from './CropButton';
import MapToolsControl from './MapToolsControl';
import SplitPreviewDialog from './SplitPreviewDialog';
import TiltRemoveDialog from './TiltRemoveDialog';
import RenameDialog from './RenameDialog';
import ExifStore from '../classes/ExifStore';
import { inPolygonBuffered, polygonAreaKm2, polygonCenter } from '../classes/PolygonUtils';
import 'leaflet-fullscreen/dist/Leaflet.fullscreen';
import 'leaflet-fullscreen/dist/leaflet.fullscreen.css';
import '../vendor/leaflet/Leaflet.Autolayers/css/leaflet.auto-layers.css';
import '../vendor/leaflet/Leaflet.Autolayers/leaflet-autolayers';

const EXIF_OPTIONS = {
    ifd0: false,
    exif: [0x9003],
    gps: [0x0001, 0x0002, 0x0003, 0x0004, 0x0005, 0x0006],
    interop: false,
    ifd1: false, // thumbnail
    xmp: true    // 云台俯仰角（drone-dji:GimbalPitchDegree），「只留正射」要用
};

const NORMAL_STYLE = {color: "#fcfcff", fillColor: "#4b96f3"};
const SELECTED_STYLE = {color: "#e74c3c", fillColor: "#e74c3c"};
const DEFAULT_SPLIT_BUFFER = 80;   // metres a frame is widened by when picking photos

// Same list, either the very same array or the same files in the same order
const sameFiles = (a, b) => a === b ||
  (!!a && !!b && a.length === b.length && a.every((file, i) => file === b[i]));

class MapPreview extends React.Component {
  static defaultProps = {
    getFiles: null,
    onPolygonChange: () => {},
    onImagesBboxChanged: () => {},
    onRemoveFiles: null,
    onNewTasks: () => {},
    projectId: null,
    getTaskInfo: null,
    basemaps: []
  };

  static propTypes = {
    getFiles: PropTypes.func.isRequired,
    onPolygonChange: PropTypes.func,
    onImagesBboxChanged: PropTypes.func,
    // Takes photos out of the upload. Offering this enables the "remove photos" tool.
    onRemoveFiles: PropTypes.func,
    // Receives the split batches (frames turned back into editable file groups).
    // Offering projectId and getTaskInfo enables the split tool.
    onNewTasks: PropTypes.func,
    projectId: PropTypes.number,
    getTaskInfo: PropTypes.func,
    basemaps: PropTypes.array
  };

  constructor(props) {
    super(props);

    this.state = {
        showLoading: true,
        error: "",
        selectMode: false,        // 剔除照片：左键拖拽框选，右键拖动平移
        selectedCount: 0,
        splitMode: false,         // 按框分任务：正在画范围
        splitCount: 0,
        autoBoundaryBusy: false,  // 正在按相机位置计算重建区域
        notice: ""
    };

    this.basemaps = {};
    this.mapBounds = null;
    this.exifData = [];
    this.hasTimestamp = true;
    this.MaxImagesPlot = 10000;

    // 照片点位 = 当前选中文件里带 GPS 的那些。每次重画都由 ExifStore 推导：文件只解析一次，
    // 删掉的文件自然消失（见 classes/ExifStore.js）
    this.exifStore = new ExifStore();
    this.loadSeq = 0;
    this.lastFiles = null;
    this.viewSet = false;
    this.fileToLayer = new Map();       // File -> circle marker, for the plotted photos
    this.selection = new Set();         // File 对象，待剔除的照片

    this.splitPolys = [];               // {id, name, latlngs, layer}
    this.splitSeq = 0;
    this.autoBoundaryBuffer = 2.0;      // metres added around the outermost camera positions
    this.splitGroup = null;
    this.splitBuffer = DEFAULT_SPLIT_BUFFER;
    this.frameDrawn = false;            // 刚画完一个范围：工具随后的自动退出不算用户要停
    this.leavingSplit = false;          // 正在退出拆分模式：别被工具的退出回调再绕回来

    this.box = null;                    // 拖拽框选状态
    this.pan = null;                    // 右键平移状态
    this.noticeTimer = null;
    this.drawTimer = null;
  }

  componentDidMount() {
    // 暴露 Leaflet 运行时给页面脚本：WebODM 用 webpack 打包，默认不挂全局
    if (!window.L) window.L = Leaflet;
    this.map = Leaflet.map(this.container, {
      scrollWheelZoom: true,
      positionControl: false,
      zoomControl: false,
      minZoom: 0,
      maxZoom: 24
    });

    this.group = L.layerGroup();
    this.group.addTo(this.map);

    // For some reason, in production this class is not added (but we need it)
    // leaflet bug?
    $(this.container).addClass("leaflet-touch");

    //add zoom control with your options
    Leaflet.control.zoom({
         position:'bottomleft'
    }).addTo(this.map);

    this.basemaps = {};
    const basemaps = this.props.basemaps;
    if (basemaps.length > 0) {
      let defaultBmLayer = null;
      let osmLayer = null;

      basemaps.forEach(bm => {
        let layer;
        const opts = {
          layers: bm.layers || '0',
          styles: bm.styles || 'default',
          format: bm.format || 'image/png',
          transparent: (bm.format || 'image/png') == 'image/png',
          attribution: bm.attribution || bm.label,
          maxZoom: (bm.maxzoom || 21) + 99,
          maxNativeZoom: bm.maxzoom || 21,
          minZoom: bm.minzoom || 0,
          subdomains: bm.subdomains || [],
        }
        if (bm.type === 'wms') {
          layer = L.tileLayer.wms(bm.url, opts);
        } else {
          layer = L.tileLayer(bm.url, opts);
        }

        if (bm['default']) {
          defaultBmLayer = layer;
        }
        if (bm.label === "OpenStreetMap"){
          osmLayer = layer;
        }

        this.basemaps[bm.label] = layer;
      });

      // Prioritize OSM layer for map preview (if available)
      if (osmLayer) osmLayer.addTo(this.map);
      else if (defaultBmLayer) defaultBmLayer.addTo(this.map);
    }

    const customLayer = L.layerGroup();
    customLayer.on("add", a => {
      const defaultCustomBm = window.localStorage.getItem('lastCustomBasemap') || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

      let url = window.prompt([_('Enter a tile URL template. Valid coordinates are:'),
_('{z}, {x}, {y} for Z/X/Y tile scheme'),
_('{−y} for flipped TMS-style Y coordinates'),
'',
_('Example:'),
'https://tile.openstreetmap.org/{z}/{x}/{y}.png'].join("\n"), defaultCustomBm);

      if (url){
        customLayer.clearLayers();
        const l = L.tileLayer(url, {
          maxNativeZoom: 24,
          maxZoom: 99,
          minZoom: 0
        });
        customLayer.addLayer(l);
        l.bringToBack();
        window.localStorage.setItem('lastCustomBasemap', url);
      }
    });
    this.basemaps[_("Custom")] = customLayer;
    this.basemaps[_("None")] = L.layerGroup();

    this.autolayers = Leaflet.control.autolayers({
        overlays: {},
        selectedOverlays: [],
        baseLayers: this.basemaps
    }).addTo(this.map);

    this.map.addControl(new L.Control.Fullscreen({
        position: 'bottomleft'
    }));

    var fullscreenchange;

    if ('onfullscreenchange' in document) {
        fullscreenchange = 'fullscreenchange';
    } else if ('onmozfullscreenchange' in document) {
        fullscreenchange = 'mozfullscreenchange';
    } else if ('onwebkitfullscreenchange' in document) {
        fullscreenchange = 'webkitfullscreenchange';
    } else if ('onmsfullscreenchange' in document) {
        fullscreenchange = 'MSFullscreenChange';
    }

    if (fullscreenchange) {
        var onFullscreenChange = L.bind(this.map._onFullscreenChange, this.map);

        this.map.whenReady(function () {
            L.DomEvent.on(document, fullscreenchange, onFullscreenChange);
        });

        this.map.on('unload', function () {
            L.DomEvent.off(document, fullscreenchange, onFullscreenChange);
        });
    }

    this.cropButton = new CropButton({
        position:'bottomleft',
        title: _("Set Reconstruction Area (optional)"),
        group: this.group,
        onPolygonCreated: this.onPolygonCreated,
        onPolygonChange: this.props.onPolygonChange,
        // 裁剪工具退出时分两种情况：用户点了裁剪图标主动停画 → 拆分模式一起退出；
        // 画完一个范围时工具也会自己退出 → 那不是要停，接着画下一个（见 addSplitPolygon）
        onToggle: cropping => {
          if (!cropping && this.state.splitMode && !this.frameDrawn && !this.leavingSplit) this.exitSplitMode();
          this.frameDrawn = false;
        }
    });
    this.map.addControl(this.cropButton);

    // 剔除照片 / 按框分任务：普通 Leaflet 控件，和缩放、全屏、裁剪排在同一条里
    this.tools = new MapToolsControl();
    this.map.addControl(this.tools);

    this.map.fitBounds([
     [13.772919746115805,
     45.664640939831735],
     [13.772825784981254,
     45.664591558975154]]);
    this.map.attributionControl.setPrefix("");

    this.loadNewFiles();
    this.syncTools();
  }

  componentDidUpdate() {
    const files = this.selectedFiles();

    // 文件列表变了（新增或剔除照片）：按新列表重画。
    // 必须先确认内容真的变了：这里的重画会触发一次更新，若仅凭数组引用判断，
    // getFiles() 每次返回新数组时就会更新 → 重画 → 更新地无限循环下去
    if (!sameFiles(files, this.lastFiles)) this.loadNewFiles();
    this.syncTools();
  }

  componentWillUnmount() {
    this.cancelDrag();
    this.rootEl.removeEventListener("mousedown", this.onRootMouseDown, true);
    this.rootEl.removeEventListener("contextmenu", this.preventContextMenu);
    document.removeEventListener("keydown", this.onKeyDown);
    clearTimeout(this.noticeTimer);
    clearTimeout(this.drawTimer);
    this.map.remove();
  }

  selectedFiles = () => this.props.getFiles() || [];

  onPolygonCreated = (polygon) => {
    if (this.state.splitMode){
      this.addSplitPolygon(polygon.getLatLngs());
      return;
    }

    const popupContainer = L.DomUtil.create('div');
    popupContainer.className = "crop-button-delete";
    const deleteLink = L.DomUtil.create('a');
    deleteLink.href = "javascript:void(0)";
    deleteLink.innerHTML = `<i class="fa fa-trash"></i> ${_("Delete")}`;
    deleteLink.onclick = (e) => {
      L.DomEvent.stop(e);
      this.cropButton.deletePolygon();
    };
    popupContainer.appendChild(deleteLink);

    polygon.bindPopup(popupContainer);
  }

  sampled = (arr, N) => {
    // Return a uniformly sampled array with max N elements
    if (arr.length <= N) return arr;
    else{
      const res = [];
      const step = arr.length / N;
      for (let i = 0; i < N; i++){
        res.push(arr[Math.floor(i * step)]);
      }

      return res;
    }
  };

  readExif = img => {
    // 文件夹导入等场景下拿到的是带 parseExif() 的包装对象，其余情况直接读 Blob
    if (img instanceof Blob) return exifr.parse(img, EXIF_OPTIONS);
    if (typeof img.parseExif === "function") return img.parseExif(EXIF_OPTIONS);
    return Promise.resolve({});
  }

  // Bring the map in line with the selected files.
  //
  // Only photos that were never read before are parsed; everything else comes from the
  // cache, so removing photos or adding a second folder is instant. If loads overlap
  // (photos added while an earlier one is still parsing) only the latest one may draw:
  // that is what used to leave a second, undeletable set of markers on the map.
  loadNewFiles = () => {
    const files = this.selectedFiles();
    this.lastFiles = files;
    const seq = ++this.loadSeq;

    const pending = this.exifStore.pending(files);
    const apply = () => {
      if (seq !== this.loadSeq) return;    // a newer load has taken over
      try{
        this.replot();
      }catch(e){
        this.setState({showLoading: false, error: e.message});
        return;
      }
      // 只在转圈确实显示着的时候才收起：同样的状态重复 set 会多触发一轮更新
      if (this.state.showLoading) this.setState({showLoading: false});
    };

    if (!pending.length){
      apply();
      return;
    }

    this.setState({showLoading: true});
    Promise.all(pending.map(f => this.readExif(f)
      .then(exif => this.exifStore.set(f, exif))
      .catch(e => {
        console.warn(e);
        return this.exifStore.set(f, null);
      })))
      .then(apply, apply);
  }

  replot = () => {
    const {entries, hasTimestamp} = this.exifStore.entries(this.selectedFiles());
    const plottedBefore = this.fileToLayer;
    this.exifData = entries;
    this.hasTimestamp = hasTimestamp;

    // 从头来过：旧的图层组整个撤掉，地图上永远只有当前这批点位
    if (this.imagesGroup){
      this.map.removeLayer(this.imagesGroup);
      this.imagesGroup = null;
    }
    if (this.capturePath){
      this.map.removeLayer(this.capturePath);
      this.capturePath = null;
    }

    this.fileToLayer = new Map();
    const images = this.sampled(entries, this.MaxImagesPlot).map(exif => {
      const layer = L.circleMarker([exif.gps.latitude, exif.gps.longitude], {
        radius: 8,
        fillOpacity: 1,
        weight: 1.5,
        color: NORMAL_STYLE.color,
        fillColor: NORMAL_STYLE.fillColor
      }).bindPopup(() => this.markerPopup(exif.image));

      layer.feature = layer.feature || {};
      layer.feature.type = "Feature";
      layer.feature.properties = layer.feature.properties || {};
      layer.feature.properties["Filename"] = exif.image.name;
      if (this.hasTimestamp) layer.feature.properties["Timestamp"] = exif.timestamp;

      this.fileToLayer.set(exif.image, layer);
      return layer;
    });

    // Only show line if we have reliable date/time info
    if (this.hasTimestamp){
      this.capturePath = L.polyline(entries.map(exif => [exif.gps.latitude, exif.gps.longitude]), {
        color: "#4b96f3",
        weight: 3
      });
      this.capturePath.addTo(this.map);
    }

    if (images.length > 0){
      this.imagesGroup = L.featureGroup(images).addTo(this.map);

      // 视图留在用户看到的地方：只有第一次、或者新照片落在当前视野之外时才重新取景
      const view = this.map.getBounds();
      const outside = entries.some(exif => !plottedBefore.has(exif.image) &&
        !view.contains([exif.gps.latitude, exif.gps.longitude]));
      if (!this.viewSet || outside){
        this.map.fitBounds(this.imagesGroup.getBounds());
        this.viewSet = true;
      }
    }
    // 已经不在上传列表里的照片不能再被选中；新建的点位都是未选中样式，只需重涂选中的
    this.selection = new Set(Array.from(this.selection).filter(file => this.fileToLayer.has(file)));
    this.applySelectionStyle(Array.from(this.selection));
    this.refreshSplitLabels();
    if (entries.length) this.props.onImagesBboxChanged(this.computeBbox(entries));
  }

  computeBbox = exifData => {
    // minx, miny, maxx, maxy
    let bbox = [Infinity, Infinity, -Infinity, -Infinity];
    exifData.forEach(ed => {
      if (ed.gps){
        bbox[0] = Math.min(bbox[0], ed.gps.longitude);
        bbox[1] = Math.min(bbox[1], ed.gps.latitude);
        bbox[2] = Math.max(bbox[2], ed.gps.longitude);
        bbox[3] = Math.max(bbox[3], ed.gps.latitude);
      }
    });
    return bbox;
  }

  getCropPolygon = () => {
    return this.cropButton.getCropPolygon();
  }

  setAlignmentPolygon = (task) => {
    if (this.alignPoly){
      this.map.removeLayer(this.alignPoly);
      this.alignPoly = null;
    }

    if (!task || !task.extent){
      if (this.imagesGroup) this.map.fitBounds(this.imagesGroup.getBounds());
      return;
    }

    const [xmin, ymin, xmax, ymax] = task.extent;

    this.alignPoly = L.polygon([
      [ymin, xmin],
      [ymax, xmin],
      [ymax, xmax],
      [ymin, xmax],
      [ymin, xmin]
    ], {
      clickable: true,
      weight: 3,
      opacity: 0.9,
      color: "#808f9b",
      fillColor: "#808f9b",
      fillOpacity: 0.2
    }).bindPopup(task.name).addTo(this.map);

    this.alignPoly.bringToBack();
    this.map.fitBounds(this.alignPoly.getBounds());
  }

  /* ---------- 剔除照片 ---------- */

  canSplit = () => !!(this.props.getTaskInfo && this.props.projectId);

  syncTools = () => {
    this.tools.update({
      canRemove: !!this.props.onRemoveFiles,
      canSplit: this.canSplit(),
      canAutoBoundary: this.autoBoundaryPoints().length >= 3,
      autoBoundaryBusy: this.state.autoBoundaryBusy,
      selectMode: this.state.selectMode,
      splitMode: this.state.splitMode,
      splitCount: this.state.splitCount,
      onToggleSelect: this.toggleSelectMode,
      onToggleSplit: this.toggleSplitMode,
      onRemoveTilted: this.removeTiltedButton,
      onAutoBoundary: this.autoBoundary
    });
  }

  /* ---------- 按相机位置生成重建区域 ---------- */

  // 已选照片的 EXIF GPS（解算前的位置）。没有 GPS 的照片无法参与。
  autoBoundaryPoints = () => {
    const pts = [];
    (this.exifData || []).forEach(e => {
      if (e && e.gps && e.gps.latitude != null && e.gps.longitude != null){
        pts.push([e.gps.longitude, e.gps.latitude]);
      }
    });
    return pts;
  }

  autoBoundary = () => {
    if (this.state.autoBoundaryBusy) return;

    const points = this.autoBoundaryPoints();
    if (points.length < 3){
      alert(_("Need at least 3 photos with GPS to derive the reconstruction area."));
      return;
    }

    if (this.getCropPolygon() && !confirm(_("A reconstruction area is already set. Replace it with the one derived from the photos?"))){
      return;
    }

    this.setState({autoBoundaryBusy: true});

    $.ajax({
      url: "/api/boundary/concave-hull/",
      method: "POST",
      contentType: "application/json",
      dataType: "json",
      data: JSON.stringify({points: points, buffer: this.autoBoundaryBuffer || 2.0})
    }).done(res => {
      const ring = res && res.features && res.features[0] && res.features[0].geometry
        ? res.features[0].geometry.coordinates[0] : null;

      if (!ring || ring.length < 4){
        this.setState({autoBoundaryBusy: false});
        alert(_("Could not derive a reconstruction area from these photos."));
        return;
      }

      const latlngs = ring.map(c => [c[1], c[0]]);
      const polygon = this.cropButton.setPolygonByLatLngs(latlngs);

      try {
        if (polygon) this.map.fitBounds(polygon.getBounds(), {padding: [30, 30]});
      } catch(e){}

      this.setState({autoBoundaryBusy: false});
    }).fail(xhr => {
      let msg = _("Request failed");
      try {
        if (xhr && xhr.responseJSON && xhr.responseJSON.error) msg = xhr.responseJSON.error;
      } catch(e){}
      this.setState({autoBoundaryBusy: false});
      alert(_("Could not derive a reconstruction area: ") + msg);
    });
  }

  markerPopup = file => {
    const root = L.DomUtil.create('div');
    const title = L.DomUtil.create('div', 'title', root);
    title.textContent = file.name;

    if (this.state.selectMode){
      const btn = L.DomUtil.create('button', 'btn btn-xs', root);
      btn.type = "button";
      btn.style.marginTop = "6px";
      const refresh = () => {
        const on = this.selection.has(file);
        btn.textContent = on ? "取消选中" : "选中这张照片";
        btn.className = "btn btn-xs " + (on ? "btn-default" : "btn-danger");
      };
      btn.onclick = e => {
        L.DomEvent.stop(e);
        this.toggleSelection([file]);
        refresh();
      };
      refresh();
    }
    return root;
  }

  toggleSelectMode = () => {
    if (this.state.selectMode) this.exitSelectMode();
    else this.enterSelectMode();
  }

  enterSelectMode = () => {
    if (this.state.splitMode) this.exitSplitMode();

    // 左键留给框选，平移改用右键拖动。先做这一步：万一 Leaflet 收尾一次没结束的拖动时
    // 抛了异常，也不能停在「监听已挂上、状态却没置」的半截状态
    try{
      this.map.dragging.disable();
    }catch(e){
      console.warn(e);
    }

    // 在地图外层截住鼠标：单击照片弹气泡、拖开框选、右键平移，都不再交给 Leaflet 的地图拖动
    this.rootEl.addEventListener("mousedown", this.onRootMouseDown, true);
    this.rootEl.addEventListener("contextmenu", this.preventContextMenu);
    document.addEventListener("keydown", this.onKeyDown);
    this.container.style.cursor = "crosshair";
    this.setState({selectMode: true});
  }

  exitSelectMode = () => {
    this.rootEl.removeEventListener("mousedown", this.onRootMouseDown, true);
    this.rootEl.removeEventListener("contextmenu", this.preventContextMenu);
    document.removeEventListener("keydown", this.onKeyDown);
    this.cancelDrag();
    try{
      this.map.dragging.enable();
    }catch(e){
      console.warn(e);
    }
    this.container.style.cursor = "";
    this.clearSelection();
    this.setState({selectMode: false, notice: ""});
  }

  // 只接管落在地图画面上的按键；缩放/全屏等控件、照片气泡、状态条照常工作
  isMapSurface = target => this.container.contains(target) &&
    !target.closest(".leaflet-control, .leaflet-popup, .map-status-bar");

  onRootMouseDown = e => {
    if (!this.isMapSurface(e.target)) return;

    if (e.button === 2 || e.button === 1){
      // 右键 / 中键拖动：平移
      e.preventDefault();
      e.stopPropagation();
      this.pan = {x: e.clientX, y: e.clientY};
      this.attachDragListeners();
      return;
    }
    if (e.button !== 0) return;

    // 地图上的左键一律接住，先不定性：原地点一下 = 看这张照片（松开后由 Leaflet 弹出气泡），
    // 拖开 = 框选——不管起点是不是压在照片上
    e.preventDefault();
    e.stopPropagation();
    const rect = this.container.getBoundingClientRect();
    this.box = {x: e.clientX - rect.left, y: e.clientY - rect.top, moved: false};
    this.attachDragListeners();
  }

  preventContextMenu = e => {
    if (this.isMapSurface(e.target)) e.preventDefault();
  }

  attachDragListeners = () => {
    window.addEventListener("mousemove", this.onDragMove);
    window.addEventListener("mouseup", this.onDragEnd);
  }

  detachDragListeners = () => {
    window.removeEventListener("mousemove", this.onDragMove);
    window.removeEventListener("mouseup", this.onDragEnd);
  }

  // 丢开一次还没拖完的框选 / 平移（比如拖到一半按了 Esc 或点了「完成」）
  cancelDrag = () => {
    this.detachDragListeners();
    this.box = null;
    this.pan = null;
    if (this.boxEl) this.boxEl.style.display = "none";
  }

  moveBox = (x, y) => {
    const b = this.box;
    this.boxEl.style.left = Math.min(b.x, x) + "px";
    this.boxEl.style.top = Math.min(b.y, y) + "px";
    this.boxEl.style.width = Math.abs(x - b.x) + "px";
    this.boxEl.style.height = Math.abs(y - b.y) + "px";
  }

  onDragMove = e => {
    if (this.pan){
      const dx = e.clientX - this.pan.x, dy = e.clientY - this.pan.y;
      if (dx || dy){
        this.map.panBy([-dx, -dy], {animate: false, noMoveStart: true});
        this.pan = {x: e.clientX, y: e.clientY};
      }
    }else if (this.box){
      const rect = this.container.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top;

      // 橡皮筋框等鼠标真的拖开了才出现，单击照片时不会闪一下
      if (!this.box.moved){
        if (Math.abs(x - this.box.x) < 4 && Math.abs(y - this.box.y) < 4) return;
        this.box.moved = true;
        this.boxEl.style.display = "block";
      }
      this.moveBox(x, y);
    }
  }

  onDragEnd = e => {
    this.detachDragListeners();

    if (this.pan){
      this.pan = null;
      return;
    }
    const b = this.box;
    if (!b) return;
    this.box = null;
    this.boxEl.style.display = "none";
    if (!b.moved) return;      // 没拖开就是一次单击：不框选（点在照片上时 Leaflet 会弹出照片气泡）

    const rect = this.container.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;

    const bounds = L.latLngBounds(
      this.map.containerPointToLatLng(L.point(Math.min(b.x, x), Math.max(b.y, y))),
      this.map.containerPointToLatLng(L.point(Math.max(b.x, x), Math.min(b.y, y)))
    );
    const files = [];
    this.fileToLayer.forEach((layer, file) => {
      if (bounds.contains(layer.getLatLng())) files.push(file);
    });

    if (!files.length){
      this.showNotice("框内没有照片");
      return;
    }
    this.toggleSelection(files);
  }

  onKeyDown = e => {
    if (e.key !== "Escape" && e.keyCode !== 27) return;
    // 焦点在页面其它输入框/控件里时，Esc 是它们的（关弹窗、清输入），不抢；
    // 焦点还在文档上（刚在地图上点过鼠标）时照常退出模式
    if (e.target !== document.body && !this.isMapSurface(e.target)) return;
    if (this.state.selectMode) this.exitSelectMode();
    else if (this.state.splitMode) this.exitSplitMode();
  }

  // 框内照片已全部选中 → 这一批取消选中；否则全部选中
  toggleSelection = files => {
    if (!files.length) return;
    const allSelected = files.every(file => this.selection.has(file));
    files.forEach(file => {
      if (allSelected) this.selection.delete(file);
      else this.selection.add(file);
    });
    this.applySelectionStyle(files);
    this.setState({selectedCount: this.selection.size});
  }

  applySelectionStyle = files => {
    files.forEach(file => {
      const layer = this.fileToLayer.get(file);
      if (layer) layer.setStyle(this.selection.has(file) ? SELECTED_STYLE : NORMAL_STYLE);
    });
  }

  clearSelection = () => {
    const files = Array.from(this.selection);
    this.selection.clear();
    this.applySelectionStyle(files);
    this.setState({selectedCount: 0});
  }

  removeSelected = () => {
    const files = Array.from(this.selection);
    if (!files.length) return;

    this.selection.clear();
    this.setState({selectedCount: 0});
    // 宿主把照片移出上传队列后更新文件列表，地图随之重画
    this.props.onRemoveFiles(files);
    this.showNotice(`已移除 ${files.length} 张`);
  }

  // 只留正射：一键去除与铅垂方向夹角超过阈值的倾斜照片（按云台俯仰角判定）。
  // 打开对话框选阈值并确认，替代原生 prompt/confirm
  removeTiltedButton = () => {
    const info = this.getTiltInfo(15);
    if (!info.hasTiltData){
      this.showNotice("照片不含云台倾角信息（DJI XMP），无法按倾角剔除");
      return;
    }
    this.tiltDialog.show();
  }

  // 对话框实时统计：某阈值下将移除/保留多少张（含无倾角数据的照片，永远保留）
  getTiltInfo = threshold => {
    const withTilt = this.exifData.filter(ed => ed.tilt !== null && ed.tilt !== undefined);
    const tilted = withTilt.filter(ed => ed.tilt > threshold);
    return {
      hasTiltData: withTilt.length > 0,
      tiltedCount: tilted.length,
      keptCount: this.exifData.length - tilted.length,
      unknownCount: this.exifData.length - withTilt.length,
      tiltedFiles: tilted.map(ed => ed.image)
    };
  }

  onTiltConfirmed = (tiltedFiles, threshold) => {
    this.props.onRemoveFiles(tiltedFiles);
    this.showNotice(`已移除 ${tiltedFiles.length} 张倾角大于 ${threshold}° 的照片`);
  }

  // 范围改名（对话框回调）：改完刷新标签并收起气泡
  handleRename = (poly, name) => {
    poly.name = name;
    this.map.closePopup();
    this.refreshSplitState();
  }

  showNotice = msg => {
    clearTimeout(this.noticeTimer);
    this.setState({notice: msg});
    this.noticeTimer = setTimeout(() => this.setState({notice: ""}), 3000);
  }

  /* ---------- 按框分任务 ---------- */

  toggleSplitMode = () => {
    if (this.state.splitMode) this.exitSplitMode();
    else this.enterSplitMode();
  }

  enterSplitMode = () => {
    if (this.state.selectMode) this.exitSelectMode();

    document.addEventListener("keydown", this.onKeyDown);

    // 每个范围的边界就是它自己任务的边界，之前画的「重建范围」不再适用
    this.cropButton.deletePolygon({triggerEvents: true});
    this.setState({splitMode: true, notice: ""}, this.startPolygonDrawing);
  }

  startPolygonDrawing = () => {
    if (!this.cropButton.isCropping()) this.cropButton.toggleCrop();
  }

  exitSplitMode = () => {
    document.removeEventListener("keydown", this.onKeyDown);
    clearTimeout(this.drawTimer);
    // 关画笔会触发 onToggle，回调里不能再调回这里
    this.leavingSplit = true;
    try{
      if (this.cropButton.isCropping()) this.cropButton.toggleCrop();
    }finally{
      this.leavingSplit = false;
    }
    this.setState({splitMode: false, notice: ""});
  }

  splitGroupLayer = () => {
    if (!this.splitGroup) this.splitGroup = L.featureGroup().addTo(this.map);
    return this.splitGroup;
  }

  // 用原生裁剪工具画出来的一个多边形：记成一个范围，再接着画下一个
  addSplitPolygon = rings => {
    // 紧接着工具会自己退出（触发 onToggle）：那是因为刚画完，不是用户要停
    this.frameDrawn = true;

    const ring = rings && rings[0] ? rings[0] : [];
    const latlngs = ring.map(ll => [ll.lat, ll.lng]);
    // 在第一个顶点上闭合时，工具会把收尾点也记成一个顶点
    if (latlngs.length > 3 &&
        latlngs[0][0] === latlngs[latlngs.length - 1][0] &&
        latlngs[0][1] === latlngs[latlngs.length - 1][1]) latlngs.pop();

    if (latlngs.length >= 3){
      const poly = {
        id: ++this.splitSeq,
        name: `范围 ${this.splitPolys.length + 1}`,
        latlngs
      };
      poly.layer = L.polygon(latlngs, {
        color: "#337ab7",
        weight: 2,
        opacity: 0.9,
        fillColor: "#337ab7",
        fillOpacity: 0.1
      })
        .bindTooltip(this.splitLabel(poly), {permanent: true, direction: "top", className: "map-split-label"})
        .bindPopup(() => this.splitPopup(poly))
        .addTo(this.splitGroupLayer());

      this.splitPolys.push(poly);

      // 工具自己的那个多边形只是为了取顶点，留着我们自己的这份就够了
      this.cropButton.deletePolygon({triggerEvents: false});
      this.refreshSplitState();
    }

    // 原生工具画完一个会自己退出；拆分模式下接着画下一个
    this.resumeDrawing();
  }

  // 等工具退完了再把它重新打开（它此刻还在退出，直接开会被自己盖掉）
  resumeDrawing = () => {
    clearTimeout(this.drawTimer);
    this.drawTimer = setTimeout(() => {
      if (this.state.splitMode && !this.cropButton.isCropping()) this.cropButton.toggleCrop();
    }, 0);
  }

  countInPolygon = poly => this.exifData.reduce((n, ed) =>
    n + (inPolygonBuffered(ed.gps.latitude, ed.gps.longitude, poly.latlngs, this.splitBuffer) ? 1 : 0), 0);

  splitLabel = poly => `${poly.name} · ${this.countInPolygon(poly)} 张`;

  splitPopup = poly => {
    const root = L.DomUtil.create('div', 'map-split-popup');
    const title = L.DomUtil.create('div', 'title', root);
    title.textContent = poly.name;

    const rename = L.DomUtil.create('a', '', root);
    rename.href = "javascript:void(0)";
    rename.innerHTML = '<i class="far fa-edit"></i> 改名';
    rename.onclick = e => {
      L.DomEvent.stop(e);
      this.renameDialog.show(poly);
    };

    const remove = L.DomUtil.create('a', '', root);
    remove.href = "javascript:void(0)";
    remove.innerHTML = '<i class="fa fa-trash"></i> 删除';
    remove.onclick = e => {
      L.DomEvent.stop(e);
      this.map.closePopup();
      this.removeSplitPolygon(poly);
    };

    return root;
  }

  removeSplitPolygon = poly => {
    this.splitGroupLayer().removeLayer(poly.layer);
    this.splitPolys = this.splitPolys.filter(p => p !== poly);
    this.refreshSplitState();
  }

  clearSplitPolygons = () => {
    this.splitPolys.forEach(poly => this.splitGroupLayer().removeLayer(poly.layer));
    this.splitPolys = [];
    this.refreshSplitState();
  }

  refreshSplitState = () => {
    this.setState({splitCount: this.splitPolys.length});
    this.refreshSplitLabels();
  }

  refreshSplitLabels = () => {
    this.splitPolys.forEach(poly => {
      if (poly.layer && poly.layer.setTooltipContent) poly.layer.setTooltipContent(this.splitLabel(poly));
    });
  }

  // What each frame will contain for a given buffer.
  buildSplitPlan = buffer => {
    const items = this.splitPolys.map(poly => {
      const members = [];
      this.exifData.forEach((ed, i) => {
        if (inPolygonBuffered(ed.gps.latitude, ed.gps.longitude, poly.latlngs, buffer)) members.push(i);
      });
      return {
        id: poly.id,
        name: poly.name,
        latlngs: poly.latlngs,
        members,
        files: members.map(i => this.exifData[i].image),
        count: members.length,
        area: polygonAreaKm2(poly.latlngs),
        center: polygonCenter(poly.latlngs)
      };
    });

    // 相邻范围各自独立筛选，允许照片重复，接边才不会有缝
    const hits = this.exifData.map(() => 0);
    items.forEach(item => item.members.forEach(i => { hits[i]++; }));

    return {
      items,
      total: this.exifData.length,
      shared: hits.filter(n => n > 1).length,
      outside: hits.filter(n => n === 0).length
    };
  }

  handleSplitBuffer = buffer => {
    this.splitBuffer = buffer;
    this.refreshSplitLabels();
  }

  showSplitPreview = () => {
    if (this.state.splitMode) this.exitSplitMode();
    this.splitDialog.show();
  }

  handleSplitDone = batches => {
    this.clearSplitPolygons();
    this.exitSplitMode();
    // 范围变回「刚导入」状态的一批批文件：创建任务、上传都交给宿主的正常上传流程
    this.props.onNewTasks(batches);
  }

  /* ---------- 渲染 ---------- */

  // 状态条里的按钮不把鼠标事件漏给 Leaflet（拖动/双击缩放），click 仍交给 React
  stopMapEvents = el => {
    if (el && !el.dataset.mapEventsStopped){
      ["mousedown", "dblclick"].forEach(type => el.addEventListener(type, e => e.stopPropagation()));
      el.dataset.mapEventsStopped = "1";
    }
  }

  renderNotice = () => {
    const {notice} = this.state;
    return notice ? <span className="map-status-notice">{notice}</span> : "";
  }

  renderSelectBar = () => {
    const {selectedCount} = this.state;
    return (
      <div className="map-status-bar map-select-bar" ref={this.stopMapEvents}>
        <span>已选中 <b>{selectedCount}</b> 张</span>
        <button type="button" className="btn btn-danger btn-xs" disabled={!selectedCount}
                title="只从本次上传中移除，不会删除硬盘上的文件"
                onClick={this.removeSelected}>移除所选{selectedCount ? ` (${selectedCount})` : ""}</button>
        <button type="button" className="btn btn-default btn-xs" disabled={!selectedCount} onClick={this.clearSelection}>清空</button>
        {this.renderNotice()}
        <span className="map-status-hint hidden-xs">左键拖拽框选 · 再框一次取消 · 右键拖动平移 · 点照片可单选</span>
        <button type="button" className="btn btn-success btn-xs" onClick={this.exitSelectMode}>
          <i className="fa fa-check"></i> 完成
        </button>
      </div>
    );
  }

  renderSplitBar = () => {
    const {splitMode, splitCount} = this.state;
    return (
      <div className="map-status-bar map-split-bar" ref={this.stopMapEvents}>
        <span>已画 <b>{splitCount}</b> 个范围</span>
        {this.renderNotice()}
        <span className="map-status-hint hidden-xs">{splitMode ? "点击加点 · 双击或右键闭合 · Esc 完成" : "点击范围可改名或删除"}</span>
        <button type="button" className="btn btn-default btn-xs" onClick={this.toggleSplitMode}>
          {splitMode ? "完成画框" : (splitCount ? "继续画框" : "画框")}
        </button>
        <button type="button" className="btn btn-default btn-xs" disabled={!splitCount} onClick={this.clearSplitPolygons}>清空</button>
        <button type="button" className="btn btn-primary btn-xs" disabled={!splitCount} onClick={this.showSplitPreview}>预览拆分</button>
      </div>
    );
  }

  download = format => {
    let output = "";
    let filename = `images.${format}`;
    if (format === 'geo'){
      filename = "geo.txt";
    }

    const feats = {
      type: "FeatureCollection",
      features: this.exifData.map(ed => {
        return {
          type: "Feature",
          properties: {
            Filename: ed.image.name,
            Timestamp: ed.timestamp
          },
          geometry:{
            type: "Point",
            coordinates: [
              ed.gps.longitude,
              ed.gps.latitude,
              ed.gps.altitude !== null ? ed.gps.altitude : 0
            ]
          }
        }
      })
    };

    if (format === 'geojson'){
      output = JSON.stringify(feats, null, 4);
    }else if (format === 'csv'){
      output = `Filename,Timestamp,Latitude,Longitude,Altitude\r\n${feats.features.map(feat => {
        return `${feat.properties.Filename},${feat.properties.Timestamp},${feat.geometry.coordinates[1]},${feat.geometry.coordinates[0]},${feat.geometry.coordinates[2]}`
      }).join("\r\n")}`;
    }else if (format === 'geo'){
      output = `EPSG:4326\r\n${feats.features.map(feat => {
        return `${feat.properties.Filename} ${feat.geometry.coordinates[0]} ${feat.geometry.coordinates[1]} ${feat.geometry.coordinates[2]}`
      }).join("\r\n")}`;
    }else{
      console.error("Invalid format");
    }

    Utils.saveAs(output, filename);
  }

  render() {
    const {showLoading, error, selectMode, splitMode, splitCount} = this.state;
    const showSplitBar = this.canSplit() && (splitMode || splitCount > 0);

    return (
      <div style={{height: "280px"}} className="map-preview" ref={(domNode) => (this.rootEl = domNode)}>
        <ErrorMessage bind={[this, 'error']} />

        <Standby
            message={_("Plotting GPS locations...")}
            show={showLoading}
            />

        {error === "" && this.exifData.length > this.MaxImagesPlot ? 
        <div className="plot-warning btn-warning" title={interpolate(_("For performance reasons, only %(num)s images are plotted"), {num: this.MaxImagesPlot})}>
          <i className="fa fa-exclamation-triangle"></i>
        </div>
        : ""}

        {error === "" ? <div className="download-control">
          <button title={_("Download")} type="button" className="btn btn-sm btn-secondary dropdown-toggle" data-toggle="dropdown">
            <i className="fa fa-download"></i>
          </button>
          <ul className="dropdown-menu">
            <li>
              <a href="javascript:void(0);" onClick={() => this.download('geojson')}><i className="fas fa-map fa-fw"></i> {_("GeoJSON")}</a>
              <a href="javascript:void(0);" onClick={() => this.download('csv')}><i className="fas fa-file-alt fa-fw"></i> {_("CSV")}</a>
              <a href="javascript:void(0);" onClick={() => this.download('geo')}><i className="fas fa-file-alt fa-fw"></i> {_("Geolocation File")}</a>
            </li>
          </ul>
        </div> : ""}

        <div 
          style={{height: "100%"}}
          ref={(domNode) => (this.container = domNode)}
        >
          {/* 框选的橡皮筋框，不吃鼠标事件 */}
          {selectMode ? <div className="map-select-box" ref={(domNode) => (this.boxEl = domNode)} style={{display: "none"}}></div> : ""}
          {selectMode ? this.renderSelectBar() : ""}
          {showSplitBar ? this.renderSplitBar() : ""}
        </div>

        {this.canSplit() ?
          <SplitPreviewDialog
            ref={(domNode) => { this.splitDialog = domNode; }}
            projectId={this.props.projectId}
            buildPlan={this.buildSplitPlan}
            getTaskInfo={this.props.getTaskInfo}
            onBufferChange={this.handleSplitBuffer}
            onSplit={this.handleSplitDone}
            />
        : ""}

        {!!this.props.onRemoveFiles ?
          <TiltRemoveDialog
            ref={(domNode) => { this.tiltDialog = domNode; }}
            getTiltInfo={this.getTiltInfo}
            onConfirm={this.onTiltConfirmed}
            />
        : ""}

        {this.canSplit() ?
          <RenameDialog
            ref={(domNode) => { this.renameDialog = domNode; }}
            title="范围名称"
            label="范围名"
            maxLength={40}
            onRename={this.handleRename}
            />
        : ""}
      </div>
    );
  }
}

export default MapPreview;
