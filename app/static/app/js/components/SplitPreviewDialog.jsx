import React from 'react';
import FormDialog from './FormDialog';
import PropTypes from 'prop-types';
import { canCrop } from '../classes/TaskSplitter';

// Below this many photos a frame cannot be reconstructed; such frames are skipped.
export const MIN_PHOTOS_PER_FRAME = 20;

// Preview of a split-by-frame run: what every frame will contain, and the button that
// turns the frames into editable batches in the upload panel. It is a dialog, so it
// never covers the map it describes. Splitting creates no tasks and uploads nothing —
// each batch is uploaded later, through the panel's normal task flow.
class SplitPreviewDialog extends React.Component {
    static propTypes = {
        projectId: PropTypes.number,
        // (buffer) => {items, shared, outside, total} for the frames drawn so far
        buildPlan: PropTypes.func.isRequired,
        // () => the task form's selection; only used for the hints, the split itself
        // works without it
        getTaskInfo: PropTypes.func,
        onBufferChange: PropTypes.func,
        onSplit: PropTypes.func            // (batches) => the frames became batches
    };

    constructor(props){
        super(props);

        this.state = {
            buffer: 80,
            plan: this.props.buildPlan(80),
            taskInfo: null
        };

        this.reset = this.reset.bind(this);
    }

    reset(){
        this.setState({plan: this.props.buildPlan(this.state.buffer), error: ""});
    }

    // The task form's selection is read when the dialog opens, never on every render:
    // while the form is still loading its processing nodes, asking it for the task
    // info throws (and a throw during render takes the whole page down).
    readTaskInfo(){
        try{
            return this.props.getTaskInfo ? this.props.getTaskInfo() : null;
        }catch(e){
            return null;
        }
    }

    // the dialog is modal: nothing happens until the user presses "拆分成批次"
    show(){
        this.setState({taskInfo: this.readTaskInfo()});
        this.formDialog.show();
    }

    hide(){
        this.formDialog.hide();
    }

    handleBufferChange = e => {
        const buffer = Math.max(0, Math.min(500, parseInt(e.target.value, 10) || 0));
        this.setState({buffer, plan: this.props.buildPlan(buffer)});
        if (this.props.onBufferChange) this.props.onBufferChange(buffer);
    }

    // Instant: the photos are already here, the batches are just groups of them.
    handleStart = done => {
        const items = this.state.plan.items.filter(item => item.count >= MIN_PHOTOS_PER_FRAME);

        if (!items.length){
            done(new Error(`所有范围的照片都不足 ${MIN_PHOTOS_PER_FRAME} 张`));
            return;
        }

        done(null);
        if (this.props.onSplit) this.props.onSplit(items);
    }

    render(){
        const {buffer, plan, taskInfo} = this.state;
        const node = taskInfo && taskInfo.selectedNode;

        const rows = plan.items.map(item => {
            const skipped = item.count < MIN_PHOTOS_PER_FRAME;
            return (<tr key={item.id} className={skipped ? "danger" : ""}>
                <td>{item.name}</td>
                <td className="text-right">{item.count}</td>
                <td className="text-right">{item.area.toFixed(2)}</td>
                <td>{item.center[0].toFixed(5)}, {item.center[1].toFixed(5)}</td>
                <td className={skipped ? "text-danger" : ""}>{skipped ? `不足 ${MIN_PHOTOS_PER_FRAME} 张，将跳过` : ""}</td>
            </tr>);
        });

        const total = plan.items.reduce((n, item) => n + item.count, 0);
        const options = (node && taskInfo.options) || [];
        // 各批次上传时才真正用到参数：按任务表单当时的选择执行，所以表单还没加载完也能拆
        const paramNote = node
            ? <span>参数与节点以各批次上传时表单的选择为准（当前 {options.length} 项 · {node.label}），每批都可以不一样</span>
            : <span>任务参数还没有加载出来：不影响拆分，各批次上传时会按表单当时的选择执行</span>;
        // 范围能写成成果边界的前提是节点支持；不支持时范围只用来挑照片，成果不会被裁到范围边缘
        const cropNote = node && !canCrop(node) ?
            <div className="text-danger">当前节点不支持边界裁剪（boundary / crop）：范围只用于筛选照片，各任务的成果不会被裁到范围边缘，相邻任务会重叠。</div>
          : "";

        return (
          <FormDialog
            ref={(domNode) => { this.formDialog = domNode; }}
            title="按框拆分预览（不上传，不创建任务）"
            saveLabel="拆分成批次"
            savingLabel="拆分中…"
            saveIcon="fa fa-check"
            handleSaveFunction={this.handleStart}
            reset={this.reset}
            getFormData={() => ({})}
            saveAction={() => {}}
            >
            <div>
              <p className="text-muted small" style={{marginBottom: 8}}>
                范围就是各任务的成果边界；照片按范围外扩 {buffer} m 判定。
                相邻范围各自独立筛选，重叠的照片会同时进入多个任务，接边才不会有缝。
              </p>

              <table className="table table-condensed" style={{marginBottom: 8}}>
                <thead>
                  <tr>
                    <th>任务名</th>
                    <th className="text-right">照片数</th>
                    <th className="text-right">面积 km²</th>
                    <th>中心坐标</th>
                    <th>提示</th>
                  </tr>
                </thead>
                <tbody>{rows}</tbody>
              </table>

              <p className="small">
                合计 {total} 张（含重复）· 原始照片 {plan.total} 张 ·
                {plan.shared} 张同时落入多个范围 · {plan.outside} 张不在任何范围内
              </p>

              <div className="form-group" style={{marginBottom: 4}}>
                <label className="col-sm-3 control-label">外扩缓冲 (m)</label>
                <div className="col-sm-3">
                  <input type="number" className="form-control" value={buffer} min="0" max="500" step="10"
                         onChange={this.handleBufferChange} />
                </div>
              </div>

              <p className="small">
                {paramNote}
              </p>
              {cropNote}

              <p className="small" style={{marginBottom: 0}}>
                <i className="fa fa-info-circle"></i> 拆分后各范围会作为独立批次回到导入面板，
                和刚导入文件时一样：每一批都可以继续剔除照片、改参数再上传，传完一批自动换下一批。
                不在任何范围内的照片会留在「未框入」批次里，不会丢失。
              </p>
            </div>
          </FormDialog>
        );
    }
}

export default SplitPreviewDialog;
