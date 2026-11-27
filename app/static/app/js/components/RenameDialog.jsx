import React from 'react';
import FormDialog from './FormDialog';
import PropTypes from 'prop-types';

// 单行改名对话框：按框拆分里给范围改名（替代原生 prompt）。
// 用法：renameDialog.show(poly) → 用户提交后回调 onRename(poly, 新名字)。
class RenameDialog extends React.Component {
    static propTypes = {
        title: PropTypes.string,
        label: PropTypes.string,
        maxLength: PropTypes.number,
        onRename: PropTypes.func.isRequired     // (target, name) => apply it here
    };

    constructor(props){
        super(props);
        this.state = {name: ""};
        this.reset = this.reset.bind(this);
        this._target = null;
    }

    reset(){
        this.setState({name: this._target ? this._target.name : "", error: ""});
    }

    // target: 要改名的对象（对话框记住它，保存时原样回调）
    show(target){
        this._target = target;
        this.formDialog.show();
    }

    handleName = e => {
        this.setState({name: e.target.value});
    }

    handleSave = done => {
        const name = this.state.name.trim();
        if (!name){
            done(new Error("名称不能为空"));
            return;
        }
        this.props.onRename(this._target, name.slice(0, this.props.maxLength || 40));
        done(null);
    }

    render(){
        return (
          <FormDialog
            ref={(domNode) => { this.formDialog = domNode; }}
            title={this.props.title || "重命名"}
            saveLabel="确定"
            savingLabel="保存中…"
            saveIcon="fa fa-check"
            handleSaveFunction={this.handleSave}
            reset={this.reset}
            getFormData={() => ({})}
            saveAction={() => {}}
            >
            <div className="form-group" style={{marginBottom: 0}}>
              <label className="col-sm-3 control-label">{this.props.label || "名称"}</label>
              <div className="col-sm-8">
                <input type="text" className="form-control" value={this.state.name}
                       maxLength={this.props.maxLength || 40} autoFocus
                       onChange={this.handleName} />
              </div>
            </div>
          </FormDialog>
        );
    }
}

export default RenameDialog;
