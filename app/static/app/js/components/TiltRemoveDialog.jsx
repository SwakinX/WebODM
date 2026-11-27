import React from 'react';
import FormDialog from './FormDialog';
import PropTypes from 'prop-types';

// 只留正射：输入倾角阈值，实时显示将移除/保留的张数，确认后一次性去除。
// 替代原生 prompt/confirm，和「按框拆分预览」一样的对话框风格。
export const DEFAULT_TILT_THRESHOLD = 15;

class TiltRemoveDialog extends React.Component {
    static propTypes = {
        // (threshold) => {hasTiltData, tiltedCount, keptCount, unknownCount, tiltedFiles}
        getTiltInfo: PropTypes.func.isRequired,
        // (tiltedFiles, threshold) => perform the removal here
        onConfirm: PropTypes.func.isRequired
    };

    constructor(props){
        super(props);
        this.state = {threshold: DEFAULT_TILT_THRESHOLD};
        this.reset = this.reset.bind(this);
    }

    reset(){
        this.setState({threshold: DEFAULT_TILT_THRESHOLD, error: ""});
    }

    show(){
        this.formDialog.show();
    }

    handleThreshold = e => {
        this.setState({threshold: Math.max(0, Math.min(90, parseInt(e.target.value, 10) || 0))});
    }

    handleStart = done => {
        const threshold = this.state.threshold;
        const info = this.props.getTiltInfo(threshold);
        if (!info.hasTiltData){
            done(new Error("照片不含云台倾角信息（DJI XMP），无法按倾角剔除"));
            return;
        }
        if (!info.tiltedCount){
            done(new Error(`没有倾角大于 ${threshold}° 的照片`));
            return;
        }
        this.props.onConfirm(info.tiltedFiles, threshold);
        done(null);
    }

    render(){
        const {threshold} = this.state;
        const info = this.props.getTiltInfo(threshold);
        const saveLabel = info.hasTiltData && info.tiltedCount ? `去除 ${info.tiltedCount} 张` : "去除";

        return (
          <FormDialog
            ref={(domNode) => { this.formDialog = domNode; }}
            title="只留正射（去除倾斜照片）"
            saveLabel={saveLabel}
            savingLabel="去除中…"
            saveIcon="fa fa-check"
            handleSaveFunction={this.handleStart}
            reset={this.reset}
            getFormData={() => ({})}
            saveAction={() => {}}
            >
            <div>
              <p className="text-muted small" style={{marginBottom: 8}}>
                按云台俯仰角判定（-90° = 正对下方）：去除与铅垂方向夹角大于阈值的照片，保留更接近正下方的。
                倾斜照片会让不做倾斜流程的正射成果拉花。
              </p>

              <div className="form-group" style={{marginBottom: 8}}>
                <label className="col-sm-4 control-label">倾角阈值（度）</label>
                <div className="col-sm-3">
                  <input type="number" className="form-control" value={threshold} min="0" max="90" step="5"
                         onChange={this.handleThreshold} autoFocus />
                </div>
              </div>

              <p className="small" style={{marginBottom: 4}}>
                {info.hasTiltData ?
                  <span>将移除 <b>{info.tiltedCount}</b> 张 · 保留 <b>{info.keptCount}</b> 张{info.unknownCount ? `（无倾角数据 ${info.unknownCount} 张，保留）` : ""}</span>
                : <span className="text-danger">照片不含云台倾角信息（DJI XMP），无法按倾角剔除</span>}
              </p>

              <p className="small text-muted" style={{marginBottom: 0}}>
                只从本次上传移除，硬盘上的文件不受影响。
              </p>
            </div>
          </FormDialog>
        );
    }
}

export default TiltRemoveDialog;
