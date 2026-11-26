import React from 'react';
import { shallow } from 'enzyme';
import NewTaskPanel from '../NewTaskPanel';

describe('<NewTaskPanel />', () => {
  it('renders without exploding', () => {
    const wrapper = shallow(<NewTaskPanel onSave={() => {}} />);
    expect(wrapper.exists()).toBe(true);
  });

  it('startUploadFlow runs the whole save sequence in one call', async () => {
    // 「依次上传全部」自动续传时用：没有第二次点击，保存流程必须自己走完
    const saved = [];
    const wrapper = shallow(<NewTaskPanel onSave={info => saved.push(info)} filesCount={2} />);
    const inst = wrapper.instance();
    inst.taskForm = {
      checkFilesCount: () => true,
      saveLastPresetToStorage: () => {},
      getTaskInfo: () => ({selectedNode: {key: "auto", id: null, label: "自动分配"}, options: [{name: "dsm", value: true}]})
    };
    wrapper.setState({editTaskFormLoaded: true});

    inst.startUploadFlow();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(saved).toHaveLength(1);
    expect(saved[0].selectedNode.key).toBe("auto");
    expect(wrapper.state("loading")).toBe(true);    // 上传开始，面板交出控制权
  });

  it('autoContinue：表单就绪的那一刻自动续传，loading 中不重复提交', async () => {
    const saved = [];
    const wrapper = shallow(<NewTaskPanel onSave={info => saved.push(info)} filesCount={2} autoContinue={true} />);
    const inst = wrapper.instance();
    inst.taskForm = {
      checkFilesCount: () => true,
      saveLastPresetToStorage: () => {},
      getTaskInfo: () => ({selectedNode: {key: "auto", id: null}, options: []})
    };

    wrapper.setState({editTaskFormLoaded: true});   // 面板重挂后表单就绪的瞬间
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(saved).toHaveLength(1);
    expect(wrapper.state("loading")).toBe(true);    // 保存流程已接管

    // 再来一次「重挂→就绪」也不会重复提交：loading 守卫挡住
    wrapper.setState({editTaskFormLoaded: false});
    wrapper.setState({editTaskFormLoaded: true});
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(saved).toHaveLength(1);
  });

  it('autoContinue=false 时不自动提交', async () => {
    const saved = [];
    const wrapper = shallow(<NewTaskPanel onSave={info => saved.push(info)} filesCount={2} />);
    const inst = wrapper.instance();
    inst.taskForm = {checkFilesCount: () => true, saveLastPresetToStorage: () => {}, getTaskInfo: () => ({})};
    wrapper.setState({editTaskFormLoaded: true});
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(saved).toHaveLength(0);
  });

  it('startUploadFlow does nothing without files or before the form loads', () => {
    const saved = [];
    const wrapper = shallow(<NewTaskPanel onSave={info => saved.push(info)} filesCount={0} />);
    const inst = wrapper.instance();
    inst.taskForm = {checkFilesCount: () => true, saveLastPresetToStorage: () => {}, getTaskInfo: () => ({})};
    wrapper.setState({editTaskFormLoaded: true});

    inst.startUploadFlow();
    expect(saved).toHaveLength(0);

    wrapper.setProps({filesCount: 2});
    wrapper.setState({editTaskFormLoaded: false});
    inst.startUploadFlow();
    expect(saved).toHaveLength(0);
  });
});