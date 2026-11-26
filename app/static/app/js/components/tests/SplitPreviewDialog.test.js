import React from 'react';
import { mount } from 'enzyme';
import SplitPreviewDialog from '../SplitPreviewDialog';

const emptyPlan = {items: [], total: 0, shared: 0, outside: 0};

describe('<SplitPreviewDialog />', () => {
  it('never asks the task form for its info while rendering', () => {
    // 回归：任务表单还在加载处理节点时 getTaskInfo() 会抛异常。以前对话框每次渲染都调它，
    // 一次异常就让整页的 React 树卸载（项目列表消失）
    let asked = 0;
    const wrapper = mount(<SplitPreviewDialog projectId={1} buildPlan={() => emptyPlan}
      getTaskInfo={() => { asked++; throw new Error("form is still loading"); }} />);

    wrapper.setProps({});
    expect(asked).toBe(0);
    expect(wrapper.text()).toContain("任务参数还没有加载出来");

    wrapper.instance().show();            // read when the dialog opens; the throw is contained
    expect(asked).toBe(1);
    expect(wrapper.text()).toContain("任务参数还没有加载出来");
  });

  it('lists what each frame will contain, and where the options come from', () => {
    const inside = {name: "a.jpg"}, outside = {name: "b.jpg"};
    const plan = {
      items: [
        {id: 1, name: "范围 1", count: 30, area: 0.0128, center: [30.001, 110.001], files: [inside], latlngs: []},
        {id: 2, name: "范围 2", count: 5, area: 0.002, center: [30.002, 110.002], files: [], latlngs: []}
      ],
      total: 2, shared: 0, outside: 1
    };
    const buffers = [];
    const taskInfo = {selectedNode: {key: "auto", id: null, label: "自动分配"}, options: [{name: "split", value: 700}, {name: "crop", value: 0}]};
    const wrapper = mount(<SplitPreviewDialog projectId={1} buildPlan={b => { buffers.push(b); return plan; }} getTaskInfo={() => taskInfo} />);

    wrapper.instance().show();
    const text = wrapper.text();
    expect(text).toContain("范围 1");
    expect(text).toContain("范围 2");
    expect(text).toContain("以各批次上传时表单的选择为准（当前 2 项 · 自动分配）");
    expect(text).toContain("不上传，不创建任务");

    // too few photos to be reconstructed
    const rows = wrapper.find("tbody tr");
    expect(rows.at(1).text()).toContain("不足 20 张，将跳过");
  });

  it('hands the frames back as batches without creating tasks or uploading anything', async () => {
    // 拆分就是「按范围重新分组刚导入的文件」：建任务、上传都留给每批自己的上传流程，
    // 所以这一步必须瞬时完成，也不该发出任何请求
    const p1 = new File(["photo"], "p1.jpg", {type: "image/jpeg"});
    const p2 = new File(["photo"], "p2.jpg", {type: "image/jpeg"});
    // count 只用于「不足 20 张就跳过」的过滤，这里造两个够大的范围，文件随意
    const frame = (id, name, files) => ({id, name, count: 40, files, latlngs: [[0, 0], [0, 1], [1, 1]], area: 0.01, center: [30, 110]});
    const plan = {items: [frame(1, "范围 1", [p1]), frame(2, "范围 2", [p2])], total: 2, shared: 0, outside: 0};
    const taskInfo = {selectedNode: {key: "auto", id: null, label: "自动分配"}, options: []};

    const requests = [];
    global.fetch = jest.fn((url, init) => { requests.push(url); return Promise.resolve({ok: true, status: 200, json: async () => ({})}); });
    const received = [];
    const wrapper = mount(<SplitPreviewDialog projectId={2} buildPlan={() => plan} getTaskInfo={() => taskInfo}
      onSplit={batches => received.push(batches)} />);
    wrapper.instance().show();

    const dialog = wrapper.instance().formDialog;
    dialog.handleSave({ preventDefault() {} });
    for (let i = 0; i < 400 && dialog.state.saving && dialog.state.showModal && !dialog.state.error; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    global.fetch = undefined;

    expect(dialog.state.error).toBe("");
    expect(dialog.state.showModal).toBe(false);                     // done immediately
    expect(received).toHaveLength(1);
    expect(received[0].map(b => b.name)).toEqual(["范围 1", "范围 2"]);
    expect(received[0][0].files[0].name).toBe("p1.jpg");
    expect(received[0][0].latlngs).toEqual([[0, 0], [0, 1], [1, 1]]);   // the boundary travels with the batch
    expect(requests).toEqual([]);                                   // no task creation, no uploads
  });

  it('still refuses when no frame has enough photos', async () => {
    const tiny = {id: 1, name: "范围 1", count: 5, files: [], latlngs: [], area: 0, center: [30, 110]};

    const tooSmall = mount(<SplitPreviewDialog projectId={2} buildPlan={() => ({items: [tiny], total: 5, shared: 0, outside: 0})}
      getTaskInfo={() => ({selectedNode: {key: "auto", id: null}, options: []})} />);
    const b = []; await new Promise(r => tooSmall.instance().handleStart(e => { b.push(e); r(); }));
    expect(b[0].message).toContain("不足 20 张");

    // 没有任务表单也能拆：参数在各批上传时才真正用到
    const noInfo = mount(<SplitPreviewDialog projectId={2}
      buildPlan={() => ({items: [Object.assign({}, tiny, {count: 30, files: [new File(["p"], "p.jpg")], latlngs: [[0, 0], [0, 1], [1, 1]]})], total: 30, shared: 0, outside: 0})}
      getTaskInfo={null} />);
    const a = []; await new Promise(r => noInfo.instance().handleStart(e => { a.push(e); r(); }));
    expect(a[0]).toBe(null);
  });

  it('warns when the node cannot crop to the frames', () => {
    const frame = (id, name) => ({id, name, count: 30, files: [], latlngs: [], area: 0.01, center: [30, 110]});
    const plan = {items: [frame(1, "范围 1")], total: 30, shared: 0, outside: 0};
    const mountFor = node => {
      const wrapper = mount(<SplitPreviewDialog projectId={2} buildPlan={() => plan} getTaskInfo={() => ({selectedNode: node, options: []})} />);
      wrapper.instance().show();
      return wrapper.text();
    };

    expect(mountFor({key: "auto", id: null, label: "自动分配", options: [{name: "crop", value: 1}, {name: "boundary", value: ""}]}))
      .not.toContain("不支持边界裁剪");
    expect(mountFor({key: "auto", id: null, label: "自动分配", options: [{name: "crop", value: 1}]}))
      .toContain("不支持边界裁剪");
  });
});
