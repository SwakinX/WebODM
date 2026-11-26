import { taskOptions, canCrop, buildBatches } from '../../classes/TaskSplitter';
import { polygonToGeoJSON } from '../../classes/PolygonUtils';

const FRAME = [[30, 110], [30, 110.002], [30.002, 110.002], [30.002, 110]];
const FRAME2 = [[30.1, 110.1], [30.1, 110.102], [30.102, 110.102], [30.102, 110.1]];
const photo = name => new File(["photo"], name, {type: "image/jpeg"});
const photos = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => photo("p" + (from + i) + ".jpg"));
// what the node can do: its full option list
const NODE_OPTIONS = [{name: "split", value: 700}, {name: "crop", value: 1}, {name: "boundary", value: ""}, {name: "sm-cluster", value: ""}];
// what the task form hands over: its `options` only list the values that are set
const FORM = {selectedNode: {key: "auto", id: null, options: NODE_OPTIONS}, options: [{name: "auto-boundary", value: true}, {name: "dsm", value: true}]};

describe('split batches', () => {
  it('makes the frame the boundary of its task, whatever the form had set', () => {
    // 回归：以前拿表单「已勾选」的那几项去判断节点能力，结果边界从来没写进任务，
    // 相邻任务的成果互相重叠而不是接边
    const options = taskOptions(FORM, FRAME);
    expect(options.map(o => o.name)).toEqual(["auto-boundary", "dsm", "crop", "boundary"]);
    expect(options.find(o => o.name === "crop").value).toBe("0");
    expect(JSON.parse(options.find(o => o.name === "boundary").value)).toEqual(polygonToGeoJSON(FRAME));
  });

  it('replaces the boundary and crop the form had', () => {
    const options = taskOptions(Object.assign({}, FORM, {options: [{name: "crop", value: 1}, {name: "boundary", value: "{old}"}]}), FRAME);
    expect(options.filter(o => o.name === "crop")).toEqual([{name: "crop", value: "0"}]);
    expect(options.filter(o => o.name === "boundary").map(o => o.value)).not.toContain("{old}");
  });

  it('leaves the options alone on a node that cannot crop', () => {
    const cropOnly = {key: "5", id: 5, options: [{name: "split", value: 700}, {name: "crop", value: 1}]};
    expect(canCrop(cropOnly)).toBe(false);
    expect(taskOptions({selectedNode: cropOnly, options: [{name: "split", value: 700}]}, FRAME)).toEqual([{name: "split", value: 700}]);
  });

  it('writes no boundary for the batch of photos that fell outside every frame', () => {
    // 「未框入」批次没有范围：即使节点支持裁剪也不能拿 undefined 去画边界
    expect(taskOptions(FORM, null)).toEqual([{name: "auto-boundary", value: true}, {name: "dsm", value: true}]);
    expect(taskOptions(FORM, [])).toEqual([{name: "auto-boundary", value: true}, {name: "dsm", value: true}]);
  });

  it('turns the frames into batches, keeping unframed photos in an extra batch', () => {
    // 拆分不再创建任务、不上传：只把范围变回「刚导入」状态的一批批文件
    const all = photos(1, 5);
    const stray = photo("STRAY_0031.jpg");
    const gcp = new File(["..."], "geo.txt", {type: "text/plain"});
    const items = [
      {name: "范围 1", latlngs: FRAME, files: [all[0], all[1], all[2]]},
      {name: "范围 2", latlngs: FRAME2, files: [all[2], all[3], all[4]]}   // p3 在两个范围里：接边要有重叠
    ];

    const batches = buildBatches(items, all.concat([stray, gcp]));

    expect(batches).toHaveLength(3);
    expect(batches[0]).toMatchObject({name: "范围 1", latlngs: FRAME});
    expect(batches[0].files.map(f => f.name)).toEqual(["p1.jpg", "p2.jpg", "p3.jpg"]);
    expect(batches[1].files.map(f => f.name)).toEqual(["p3.jpg", "p4.jpg", "p5.jpg"]);
    // 不在任何范围内的照片（杂片、GCP 文件、没 GPS 的照片）不会悄悄消失
    expect(batches[2].name).toContain("未框入");
    expect(batches[2].latlngs).toBe(null);
    expect(batches[2].files.map(f => f.name)).toEqual(["STRAY_0031.jpg", "geo.txt"]);
  });

  it('makes no leftover batch when every photo is framed', () => {
    const files = photos(1, 3);
    const items = [{name: "范围 1", latlngs: FRAME, files}];
    expect(buildBatches(items, files)).toHaveLength(1);
    expect(buildBatches([], photos(1, 3))).toHaveLength(1);       // 没画范围也要保得住照片
  });
});
