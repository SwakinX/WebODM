import React from 'react';
import ReactDOM from 'ReactDOM';
import L from 'leaflet';
import '../css/CropButton.scss';
import PropTypes from 'prop-types';
import { _ } from '../classes/gettext';

const Colors = {
    fill: '#fff',
    stroke: '#1a1a1a'
};

class CropButton extends React.Component {
  static defaultProps = {
    group: null,
    title: _("Crop"),
    color: "#ffa716",
    pulse: false,
        onPolygonCreated: () => {},
        onPolygonChange: () => {},
        willCrop: () => {},
        onToggle: () => {}
    };

    static propTypes = {
        map: PropTypes.object.isRequired,
        group: PropTypes.object,
        title: PropTypes.string,
        color: PropTypes.string,
        pulse: PropTypes.bool,
        onPolygonCreated: PropTypes.func,
        onPolygonChange: PropTypes.func,
        onToggle: PropTypes.func
    };

  constructor(props){
    super(props);

    this.state = {
        cropping: false,
        shiftPressed: false
    }

    this.map = props.map;
    this.group = props.group;
    if (!this.group){
        this.group = L.layerGroup();
        this.group.addTo(this.map);
    }
  }

  componentWillUnmount(){
    // 画到一半控件被拆（换批/关面板会重挂地图）时，document 上的 Shift 监听会永久残留
    if (this.state.cropping){
        document.removeEventListener('keydown', this.handleKeyDown);
        document.removeEventListener('keyup', this.handleKeyUp);
    }
  }

  toggleCrop = (e) => {
        const { cropping } = this.state;

        let crop = !cropping;
        if (!crop) {
            if (this.captureMarker) {
                this.captureMarker.off('click', this.handleMarkerClick);
                this.captureMarker.off('dblclick', this.handleMarkerDblClick);
                this.captureMarker.off('mousemove', this.handleMarkerMove);
                this.captureMarker.off('contextmenu', this.handleMarkerContextMenu);

                this.map.off('move', this.onMapMove);
                this.map.off('resize', this.onMapResize);

                this.group.removeLayer(this.captureMarker);
                this.captureMarker = null;
            }

            document.removeEventListener('keydown', this.handleKeyDown);
            document.removeEventListener('keyup', this.handleKeyUp);

            if (this.acceptMarker) {
                this.group.removeLayer(this.acceptMarker);
                this.acceptMarker = null;
            }
            if (this.measureBoundary) {
                this.group.removeLayer(this.measureBoundary);
                this.measureBoundary = null;
            }
            if (this.measureArea) {
                this.group.removeLayer(this.measureArea);
                this.measureArea = null;
            }
        }else{
            if (e && this.props.willCrop()) return;

            if (!this.captureMarker) {
                this.captureMarker = L.marker(this.map.getCenter(), {
                    clickable: true,
                    zIndexOffset: 10001
                }).setIcon(L.divIcon({
                    iconSize: this.map.getSize().multiplyBy(2),
                    className: "crop-button-marker-layer"
                })).addTo(this.group);

                this.captureMarker.on('click', this.handleMarkerClick);
                this.captureMarker.on('dblclick', this.handleMarkerDblClick);
                this.captureMarker.on('mousemove', this.handleMarkerMove);
                this.captureMarker.on('contextmenu', this.handleMarkerContextMenu);

                this.map.on('move', this.onMapMove);
                this.map.on('resize', this.onMapResize);
            }

            document.addEventListener('keydown', this.handleKeyDown);
            document.addEventListener('keyup', this.handleKeyUp);

            this.deletePolygon();

            // Reset latlngs
            this.latlngs = [];
        }

        this.setState({cropping: !cropping, shiftPressed: false});
        this.props.onToggle(!cropping);
    }

    getMouseLatLng = (e) => {
        let latlng = this.map.mouseEventToLatLng(e.originalEvent);
        if (this.state.shiftPressed && this.latlngs.length > 0) {
            latlng = this.snapToAngle(this.latlngs[this.latlngs.length - 1], latlng);
        }
        return latlng;
    }

    handleMarkerClick = e => {
        L.DomEvent.stop(e);

        const latlng = this.getMouseLatLng(e);
        this.uniqueLatLonPush(latlng);

        if (this.latlngs.length >= 1) {
            if (!this.measureBoundary) {
                this.measureBoundary = L.polyline(this.latlngs.concat(latlng), {
                    clickable: false,
                    color: Colors.stroke,
                    weight: 2,
                    opacity: 0.9,
                    fill: false,
                }).addTo(this.group);
            } else {
                this.measureBoundary.setLatLngs(this.latlngs.concat(latlng));
            }
        }

        if (this.latlngs.length >= 2) {
            if (!this.measureArea) {
                this.measureArea = L.polygon(this.latlngs.concat(latlng), {
                    clickable: false,
                    stroke: false,
                    fillColor: Colors.fill,
                    fillOpacity: 0.2,
                }).addTo(this.group);
            } else {
                this.measureArea.setLatLngs(this.latlngs.concat(latlng));
            }
        }

        if (this.latlngs.length >= 3) {
            if (this.acceptMarker) {
                this.group.removeLayer(this.acceptMarker);
                this.acceptMarker = null;
            }

            const onAccept = e => {
                L.DomEvent.stop(e);
                this.confirmPolygon();
                return false;
            };

            let acceptLatlng = this.latlngs[0];

            this.acceptMarker = L.marker(acceptLatlng, {
                icon: L.icon({
                iconUrl: `/static/app/img/accept.png`,
                iconSize: [20, 20],
                iconAnchor: [10, 10],
                className: "crop-button-accept-button",
                }),
                zIndexOffset: 99999
            }).addTo(this.group)
                .on("click", onAccept)
                .on("contextmenu", onAccept);
        }
    }

    deletePolygon = (opts = {}) => {
        if (this.polygon){
            const remove = () => {
                if (this.polygon !== null) this.group.removeLayer(this.polygon);
                this.polygon = null;
                if (opts.triggerEvents) this.props.onPolygonChange(null);
            };

            if (opts.fade){
                this.polygon._path.classList.add("fade");
                setTimeout(remove, 1500);
            }else{
                remove();
            }
        }
    }

    confirmPolygon = () => {
        if (this.latlngs.length >= 3){
            this.polygon = L.polygon(this.latlngs, {
                clickable: true,
                weight: 3,
                opacity: 0.9,
                color: this.props.color,
                fillColor: this.props.color,
                fillOpacity: 0.2,
                className: "crop" + (this.props.pulse ? " pulse" : "")
        }).addTo(this.group);
            this.props.onPolygonCreated(this.polygon);
            this.props.onPolygonChange(this.getCropPolygon());
        }

        this.toggleCrop();
    }

    // 程序化设置多边形：按相机位置自动生成重建区域时走这里，等同于用户手画完成后确认
    setPolygonByLatLngs = (latlngs) => {
        if (!latlngs || latlngs.length < 3) return null;

        if (this.polygon){
            this.group.removeLayer(this.polygon);
            this.polygon = null;
        }

        this.polygon = L.polygon(latlngs, {
            clickable: true,
            weight: 3,
            opacity: 0.9,
            color: this.props.color,
            fillColor: this.props.color,
            fillOpacity: 0.2,
            className: "crop" + (this.props.pulse ? " pulse" : "")
        }).addTo(this.group);

        this.props.onPolygonCreated(this.polygon);
        this.props.onPolygonChange(this.getCropPolygon());
        return this.polygon;
    }

    getCropPolygon = () => {
        if (!this.polygon) return null;
        return this.polygon.toGeoJSON(14);
    }

    uniqueLatLonPush = latlng => {
        if (this.latlngs.length === 0) this.latlngs.push(latlng);
        else{
            const last = this.latlngs[this.latlngs.length - 1];
            if (last.lat !== latlng.lat || last.lng !== latlng.lng) this.latlngs.push(latlng);
        }
    };

    handleMarkerDblClick = e => {
        if (this.latlngs.length >= 2){
            const latlng = this.getMouseLatLng(e);
            this.uniqueLatLonPush(latlng);
            this.confirmPolygon();
        }
    }

    handleMarkerMove = e => {
        const latlng = this.getMouseLatLng(e);

        let lls = this.latlngs.concat(latlng);
        lls.push(lls[0]);
        if (this.measureBoundary) {
            this.measureBoundary.setLatLngs(lls);
        }
        if (this.measureArea) {
            this.measureArea.setLatLngs(lls);
        }
    }

    // Snap the current point to the nearest 30deg angle
    snapToAngle = (lastPoint, currentPoint) => {
        const dx = currentPoint.lng - lastPoint.lng;
        const dy = currentPoint.lat - lastPoint.lat;
        
        const angle = Math.atan2(dy, dx);
        const snapAngle = Math.round(angle / (Math.PI / 6)) * (Math.PI / 6);
        const distance = Math.sqrt(dx * dx + dy * dy);
        
        const snappedLng = lastPoint.lng + Math.cos(snapAngle) * distance;
        const snappedLat = lastPoint.lat + Math.sin(snapAngle) * distance;
        
        return L.latLng(snappedLat, snappedLng);
    }

    handleKeyDown = e => {
        if (e.key === 'Shift') {
            this.setState({ shiftPressed: true });
        }
    }

    handleKeyUp = e => {
        if (e.key === 'Shift') {
            this.setState({ shiftPressed: false });
        }
    }

    handleMarkerContextMenu = e => {
        if (this.latlngs.length >= 2){
            const latlng = this.getMouseLatLng(e);
            this.uniqueLatLonPush(latlng);
            this.confirmPolygon();
        }else if (this.state.cropping){
            this.toggleCrop();
        }

        return false;
    }

    onMapMove = () => {
        if (this.captureMarker) this.captureMarker.setLatLng(this.map.getCenter());
    };

    onMapResize = () => {
        if (this.captureMarker && this._map) this.captureMarker.setIcon(L.divIcon({
            iconSize: this._map.getSize().multiplyBy(2)
        }));
    }
  
    render() {
        return (<div>
            <a href="javascript:void(0);"
                onClick={this.toggleCrop} 
                title={this.props.title}
                className={"leaflet-control-crop-button leaflet-bar-part theme-secondary " + (this.state.cropping ? "selected" : "")}><i className="fa fa-crop-alt"></i></a>
        </div>);
    }
}

export default L.Control.extend({
    _btn: null,
    
    options: {
        position: 'topright'
    },

    onAdd: function (map) {
        var container = L.DomUtil.create('div', 'crop-button leaflet-control-crop leaflet-bar leaflet-control');
        L.DomEvent.disableClickPropagation(container);
        ReactDOM.render(<CropButton ref={(domNode) => this._btn = domNode} map={map}
                                    group={this.options.group}
                                    title={this.options.title}
                                    color={this.options.color}
                                    pulse={this.options.pulse}
                                    willCrop={this.options.willCrop}
                                    onToggle={this.options.onToggle}
                                    onPolygonCreated={this.options.onPolygonCreated}
                                    onPolygonChange={this.options.onPolygonChange} />, container);

        this._container = container;
        return container;
    },

    // Leaflet 拆掉的只是 DOM：不卸载的话 React 组件和它引用的整张地图会滞留在内存里
    onRemove: function () {
        if (this._container){
            ReactDOM.unmountComponentAtNode(this._container);
            this._container = null;
            this._btn = null;
        }
    },

    deletePolygon: function(opts = {}){
        return this._btn.deletePolygon(opts);
    },

    getCropPolygon: function(){
        return this._btn.getCropPolygon();
    },

    // Put a polygon on the map without any drawing gesture (used when the area is
    // derived from photo GPS). Returns the Leaflet polygon so callers can zoom to it.
    setPolygonByLatLngs: function(latlngs){
        return this._btn.setPolygonByLatLngs(latlngs);
    },

    // Start / stop drawing from the outside. "Split by frame" uses it to keep drawing
    // frame after frame with the same gestures as the reconstruction area tool.
    toggleCrop: function(){
        return this._btn.toggleCrop();
    },

    isCropping: function(){
        return !!(this._btn && this._btn.state.cropping);
    }
});
