import React from 'react';
import ReactDOM from 'ReactDOM';
import L from 'leaflet';
import PropTypes from 'prop-types';
import '../css/MapToolsControl.scss';

// Buttons of the "remove photos" and "split by frame" tools. They live in a plain
// Leaflet control, so they sit in the same bar, with the same look, as the zoom,
// fullscreen and crop buttons of the map, and follow it in fullscreen mode.
class MapTools extends React.Component {
  static defaultProps = {
    canRemove: false,
    canSplit: false,
    selectMode: false,
    splitMode: false,
    splitCount: 0
  };

  static propTypes = {
    canRemove: PropTypes.bool,           // the host can take photos out of the upload
    canSplit: PropTypes.bool,            // the host can create tasks from frames
    selectMode: PropTypes.bool,
    splitMode: PropTypes.bool,
    splitCount: PropTypes.number,
    onToggleSelect: PropTypes.func,
    onToggleSplit: PropTypes.func,
    onRemoveTilted: PropTypes.func       // one-click: remove photos with a large gimbal tilt
  };

  render(){
    const { canRemove, canSplit, selectMode, splitMode, splitCount, onToggleSelect, onToggleSplit, onRemoveTilted } = this.props;

    return (<div>
      {canRemove ?
        <a href="javascript:void(0);"
            title={selectMode ? "完成照片剔除" : "剔除照片：框选混入本项目的照片，上传前移除"}
            onClick={onToggleSelect}
            className={"leaflet-bar-part theme-secondary" + (selectMode ? " selected" : "")}><i className="fa fa-trash"></i></a>
      : ""}
      {canRemove && onRemoveTilted ?
        <a href="javascript:void(0);"
            title="只留正射：一键去除云台倾角大的照片（倾斜拍照时 DOM 会拉花）"
            onClick={onRemoveTilted}
            className="leaflet-bar-part theme-secondary"><i className="fa fa-angle-double-down"></i></a>
      : ""}
      {canSplit ?
        <a href="javascript:void(0);"
            title={splitMode ? "完成画框" : "按框分任务：画多个范围，每个范围生成一个独立任务"}
            onClick={onToggleSplit}
            className={"leaflet-bar-part theme-secondary" + (splitMode ? " selected" : "") + (splitCount ? " has-items" : "")}>
              <i className="fa fa-vector-square"></i>{splitCount ? <span className="map-tools-badge">{splitCount > 99 ? "99+" : splitCount}</span> : ""}
            </a>
      : ""}
    </div>);
  }
}

export default L.Control.extend({
  options: {
    position: 'bottomleft'
  },

  onAdd: function (map) {
    this.container = L.DomUtil.create('div', 'map-tools leaflet-bar leaflet-control');
    L.DomEvent.disableClickPropagation(this.container);
    return this.container;
  },

  // Leaflet 拆掉的只是 DOM：不卸载的话 React 组件和它引用的整张地图会滞留在内存里
  onRemove: function () {
    if (this.container) ReactDOM.unmountComponentAtNode(this.container);
    this.container = null;
  },

  update: function (props) {
    if (this.container) ReactDOM.render(<MapTools {...props} />, this.container);
  }
});
