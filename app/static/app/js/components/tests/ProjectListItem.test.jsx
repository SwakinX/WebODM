import React from 'react';
import { shallow } from 'enzyme';
import ReactDOM from 'react-dom';
import ProjectListItem from '../ProjectListItem';
import createHistory from 'history/createBrowserHistory';
const projectMock = require('../../tests/utils/MockLoader').load("project.json");

// Dropzone 替身：贴近真实行为——addFile 设 upload.filename（会重置掉旧后缀），
// emit("addedfiles") 触发组件真正的累积处理器
const dzStub = inst => {
  const emitted = [];
  inst.dz = {
    files: [],
    removeAllFiles: jest.fn(function(){ this.files.length = 0; }),
    addFile: jest.fn(function(f){
      f.upload = {uuid: "u", progress: 0, total: f.size, bytesSent: 0, filename: f.name};
      this.files.push(f);
    }),
    emit: jest.fn((ev, files) => {
      emitted.push([ev, files.map(f => (f.upload && f.upload.filename) || f.name)]);
      if (ev === "addedfiles") inst.handleAddedFiles(files);
    })
  };
  return emitted;
};

const jpg = name => new File(["photo"], name, {type: "image/jpeg"});

describe('<ProjectListItem />', () => {
  it('renders without exploding', () => {
    const wrapper = shallow(<ProjectListItem
    	history={createHistory()}
    	data={projectMock} />);
    expect(wrapper.exists()).toBe(true);
  });

  it('split batches: frames become editable groups, nothing is lost on skip/cancel', () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};                      // no network in this test
    const emitted = dzStub(inst);

    const p1 = jpg("p1.jpg"), p2 = jpg("p2.jpg"), p3 = jpg("p3.jpg"), stray = jpg("STRAY.jpg");
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {files: [p1, p2, p3, stray]})});

    inst.handleSplitDone([
      {name: "范围 1", latlngs: [[0, 0], [0, 1], [1, 1]], files: [p1, p2]},
      {name: "范围 2", latlngs: [[1, 1], [1, 2], [2, 2]], files: [p2, p3]}
    ]);

    let batches = wrapper.state("splitBatches");
    expect(batches.map(b => b.name)).toEqual(["范围 1", "范围 2", "未框入（1 张）"]);
    expect(wrapper.state("splitBatchIndex")).toBe(0);
    expect(emitted[emitted.length - 1]).toEqual(["addedfiles", ["p1.jpg", "p2.jpg"]]);
    expect(inst.dz.files.map(f => f.name)).toEqual(["p1.jpg", "p2.jpg"]);

    // 用户在批次 1 里剔除了 p2，然后切到批次 2：编辑写回批次 1，不丢
    inst.dz.files = [p1];
    wrapper.setState({upload: Object.assign(wrapper.state("upload"), {files: [p1]})});
    inst.selectBatch(1);
    batches = wrapper.state("splitBatches");
    expect(batches[0].files).toEqual([p1]);
    expect(wrapper.state("splitBatchIndex")).toBe(1);
    expect(emitted[emitted.length - 1]).toEqual(["addedfiles", ["p2.jpg", "p3.jpg"]]);

    // 跳过批次 2：范围 1 和「未框入」留下，「未框入」成为当前批
    inst.skipBatch();
    batches = wrapper.state("splitBatches");
    expect(batches.map(b => b.name)).toEqual(["范围 1", "未框入（1 张）"]);
    expect(wrapper.state("splitBatchIndex")).toBe(1);
    expect(emitted[emitted.length - 1]).toEqual(["addedfiles", ["STRAY.jpg"]]);
    wrapper.setState({upload: Object.assign(wrapper.state("upload"), {files: [stray]})});

    // 取消拆分：还留下的照片全部合并回一个普通导入（范围 1 剩的 p1 + 未框入的 stray），一张都不丢
    inst.cancelSplit();
    expect(wrapper.state("splitBatches")).toBe(null);
    expect(wrapper.state("splitBatchIndex")).toBe(0);
    expect(emitted[emitted.length - 1]).toEqual(["addedfiles", ["p1.jpg", "STRAY.jpg"]]);
  });

  it('装批次时 reset 和 addedfiles 挤在同一个批量更新里，总数也不会翻倍', () => {
    // 回归：「拆分成批次」按钮的事件里 removeAllFiles→reset（清零）和 addedfiles（累加）
    // 被 React 批处理排队，旧实现从 this.state 读文件列表——读到清零前的旧值，
    // 原始 60 张 + 本批 34 张 = 94，照片数量凭空增加
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    const jpg = n => new File(["photo"], "p" + n + ".jpg", {type: "image/jpeg"});
    const original = [jpg(1), jpg(2), jpg(3), jpg(4)];
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {
      files: original, totalCount: original.length, totalBytes: 4000
    })});

    const batch = [jpg(101), jpg(102)];
    ReactDOM.unstable_batchedUpdates(() => {
      inst.resetUploadState();      // removeAllFiles 触发的 reset（排队，尚未生效）
      inst.handleAddedFiles(batch); // 紧跟着的 addedfiles
    });

    expect(wrapper.state("upload").files).toEqual(batch);
    expect(wrapper.state("upload").totalCount).toBe(2);
  });

  it('「依次上传全部」：先提交当前批，之后每批装回自动续传，取消拆分即停', async () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};
    inst.taskList = {refresh: () => {}};
    const submitted = [];
    inst.newTaskPanel = {startUploadFlow: () => submitted.push(1)};
    dzStub(inst);

    const p1 = jpg("p1.jpg"), p3 = jpg("p3.jpg");
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {files: [p1, p3]})});
    inst.handleSplitDone([
      {name: "范围 1", latlngs: [[0, 0], [0, 1], [1, 1]], files: [p1]},
      {name: "范围 2", latlngs: [[1, 1], [1, 2], [2, 2]], files: [p3]}
    ]);

    inst.uploadAllBatches();
    expect(submitted).toHaveLength(1);              // 当前批立刻提交

    inst.newTaskAdded();                            // 第 1 批传完 → 装 第 2 批 + 自动续传
    expect(wrapper.state("splitBatches").map(b => b.name)).toEqual(["范围 2"]);
    // dz 桩不触发真正的 addedfiles 处理器（loadBatch 的 reset 会把 editing 置回、
    // 该处理器再置位 true），这里补上它的效果
    wrapper.setState({upload: Object.assign(wrapper.state("upload"), {editing: true})});
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(submitted).toHaveLength(2);

    inst.cancelSplit();                             // 取消拆分后不再续传
    expect(wrapper.state("splitBatches")).toBe(null);
    inst.resumeAutoUpload();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(submitted).toHaveLength(2);
  });

  it('split batches: finishing one upload loads the next batch, the last one exits batch mode', () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};
    inst.taskList = {refresh: () => {}};          // 任务列表已展开过（第一次 newTaskAdded 会展开它）
    const emitted = dzStub(inst);

    const p1 = jpg("p1.jpg"), p3 = jpg("p3.jpg");
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {files: [p1, p3]})});
    inst.handleSplitDone([
      {name: "范围 1", latlngs: [[0, 0], [0, 1], [1, 1]], files: [p1]},
      {name: "范围 2", latlngs: [[1, 1], [1, 2], [2, 2]], files: [p3]}
    ]);

    // 批次 1 的任务建好了 → 自动装批次 2
    inst.newTaskAdded();
    expect(wrapper.state("splitBatches").map(b => b.name)).toEqual(["范围 2"]);
    expect(wrapper.state("splitBatchIndex")).toBe(0);
    expect(emitted[emitted.length - 1]).toEqual(["addedfiles", ["p3.jpg"]]);

    // 传完最后一批：批次模式自动结束（和没有拆过一样）
    inst.newTaskAdded();
    expect(wrapper.state("splitBatches")).toBe(null);
    expect(wrapper.state("upload").editing).toBe(false);
  });

  it('autoContinue 标志：点「依次上传全部」置位并传给面板，取消拆分即灭', () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};
    inst.taskList = {refresh: () => {}};
    const submitted = [];
    inst.newTaskPanel = {startUploadFlow: () => submitted.push(1)};
    dzStub(inst);
    const p1 = jpg("p1.jpg"), p3 = jpg("p3.jpg");
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {files: [p1, p3]})});
    inst.handleSplitDone([
      {name: "范围 1", latlngs: [[0, 0], [0, 1], [1, 1]], files: [p1]},
      {name: "范围 2", latlngs: [[1, 1], [1, 2], [2, 2]], files: [p3]}
    ]);
    wrapper.setState({upload: Object.assign(wrapper.state("upload"), {editing: true})});

    inst.uploadAllBatches();
    expect(wrapper.state("autoUploadAll")).toBe(true);
    expect(wrapper.find("NewTaskPanel").prop("autoContinue")).toBe(true);
    expect(submitted).toHaveLength(1);              // 当前批立刻提交

    inst.cancelSplit();
    expect(wrapper.state("autoUploadAll")).toBe(false);
  });

  it('没有批次时 uploadAllBatches 是空操作（标志不能残留到普通导入）', () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};
    inst.newTaskPanel = {startUploadFlow: () => { throw new Error("must not submit"); }};
    inst.uploadAllBatches();
    expect(wrapper.state("autoUploadAll")).toBe(false);
  });

  it('cancelSplit 合并重叠批次时同一张照片只保留一份', () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};
    const emitted = dzStub(inst);
    const p1 = jpg("p1.jpg"), p2 = jpg("p2.jpg");   // p2 在两个范围里（接边重叠）
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {files: [p1, p2]})});
    inst.handleSplitDone([
      {name: "范围 1", latlngs: [[0, 0], [0, 1], [1, 1]], files: [p1, p2]},
      {name: "范围 2", latlngs: [[1, 1], [1, 2], [2, 2]], files: [p2]}
    ]);

    inst.cancelSplit();
    expect(emitted[emitted.length - 1]).toEqual(["addedfiles", ["p1.jpg", "p2.jpg"]]);
  });

  it('换批装回时同批重名文件补序号后缀（addFile 会把原导入的后缀重置掉）', () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};
    const emitted = dzStub(inst);
    const a1 = jpg("DJI_0001.jpg"), a2 = jpg("DJI_0001.jpg");   // 两个不同对象、同名
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {files: [a1, a2]})});
    inst.handleSplitDone([{name: "范围 1", latlngs: [[0, 0], [0, 1], [1, 1]], files: [a1, a2]}]);

    expect(emitted[emitted.length - 1]).toEqual(["addedfiles", ["DJI_0001.jpg", "DJI_0001_1.jpg"]]);
  });

  it('换批在一次批量更新内完成：editing 不中断，面板不闪断（依次上传全部依赖它）', () => {
    const wrapper = shallow(<ProjectListItem history={createHistory()} data={projectMock} />);
    const inst = wrapper.instance();
    inst.refresh = () => {};
    inst.taskList = {refresh: () => {}};
    dzStub(inst);
    const p1 = jpg("p1.jpg"), p3 = jpg("p3.jpg");
    wrapper.setState({upload: Object.assign(inst.getDefaultUploadState(), {files: [p1, p3]})});
    inst.handleSplitDone([
      {name: "范围 1", latlngs: [[0, 0], [0, 1], [1, 1]], files: [p1]},
      {name: "范围 2", latlngs: [[1, 1], [1, 2], [2, 2]], files: [p3]}
    ]);
    wrapper.setState({upload: Object.assign(wrapper.state("upload"), {editing: true})});

    // ajax 回调里的 newTaskAdded → loadBatch：reset 与 addedfiles 必须落在同一次
    // flush 里，editing 不能出现可观测的 false（否则面板卸载重挂、续传断链）
    inst.newTaskAdded();
    expect(wrapper.state("upload").editing).toBe(true);
    expect(wrapper.find("NewTaskPanel").exists()).toBe(true);
  });
});
